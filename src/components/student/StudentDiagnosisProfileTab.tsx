// src/components/student/StudentDiagnosisProfileTab.tsx
"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { supabase } from "@/lib/supabase";
import { formatMathTextForWeb, getCleanUrl } from "@/app/clinic/viewer/utils";
import {
  DISAGREEMENT_REASON_LABELS,
  FIELD_ISSUE_TYPE_LABELS,
  TEACHER_OBSERVATION_TAG_PRESETS,
  type DiagnosisFeedbackItem,
  type DiagnosisVerdict,
  type DisagreementReason,
  type EvidenceQuestionItem,
  type FeedbackScope,
  type FieldIssueType,
  type NodeDiagnosisStatus,
  type Stage0ValidationMetrics,
  type StudentNodeMasteryItem,
  type StudentProfileSummary,
} from "@/lib/studentProfileDiagnosis";

interface Props {
  studentId: string;
  studentName: string;
}

type StatusFilter = "WEAK" | "WATCH" | "STRONG" | "HOLD" | "ALL";
type TrackFilter = "ALL" | "CURRICULUM" | "THINKING";

const STATUS_META: Record<
  NodeDiagnosisStatus,
  { label: string; badgeClass: string; barClass: string }
> = {
  WEAK: {
    label: "반복 취약 (3회+ 오답)",
    badgeClass: "bg-rose-100 text-rose-700 border-rose-200",
    barClass: "bg-rose-500",
  },
  WATCH: {
    label: "관찰 필요",
    badgeClass: "bg-amber-100 text-amber-800 border-amber-200",
    barClass: "bg-amber-500",
  },
  STABLE: {
    label: "안정",
    badgeClass: "bg-sky-100 text-sky-700 border-sky-200",
    barClass: "bg-sky-500",
  },
  MASTERED: {
    label: "우수 숙달",
    badgeClass: "bg-emerald-100 text-emerald-700 border-emerald-200",
    barClass: "bg-emerald-500",
  },
  HOLD_LOW_SAMPLE: {
    label: "판정 보류 (<3문항)",
    badgeClass: "bg-slate-100 text-slate-500 border-slate-200",
    barClass: "bg-slate-400",
  },
};

const VERDICT_META: Record<
  DiagnosisVerdict,
  { short: string; activeClass: string; idleClass: string }
> = {
  ACCURATE: {
    short: "👍 정확해요",
    activeClass: "bg-emerald-600 text-white border-emerald-600 shadow-sm",
    idleClass: "bg-white text-slate-600 border-slate-200 hover:bg-emerald-50 hover:text-emerald-700 hover:border-emerald-200",
  },
  PARTIAL: {
    short: "△ 일부만 맞아요",
    activeClass: "bg-amber-500 text-white border-amber-500 shadow-sm",
    idleClass: "bg-white text-slate-600 border-slate-200 hover:bg-amber-50 hover:text-amber-700 hover:border-amber-200",
  },
  INACCURATE: {
    short: "✕ 실제와 달라요",
    activeClass: "bg-rose-600 text-white border-rose-600 shadow-sm",
    idleClass: "bg-white text-slate-600 border-slate-200 hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200",
  },
};

function daysAgoLabel(iso: string | null): string {
  if (!iso) return "-";
  const diffDays = Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
  if (diffDays <= 0) return "오늘";
  if (diffDays === 1) return "어제";
  return `${diffDays}일 전`;
}

export default function StudentDiagnosisProfileTab({ studentId, studentName }: Props) {
  const [lookbackDays, setLookbackDays] = useState<number>(120);
  const [includeDiagnostic, setIncludeDiagnostic] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const [migrationApplied, setMigrationApplied] = useState<boolean>(true);
  const [summary, setSummary] = useState<StudentProfileSummary | null>(null);
  const [nodes, setNodes] = useState<StudentNodeMasteryItem[]>([]);
  const [feedbacks, setFeedbacks] = useState<DiagnosisFeedbackItem[]>([]);
  const [validationMetrics, setValidationMetrics] = useState<Stage0ValidationMetrics | null>(null);

  const [statusFilter, setStatusFilter] = useState<StatusFilter>("WEAK");
  const [trackFilter, setTrackFilter] = useState<TrackFilter>("ALL");

  // 선생님 관찰 태그 & 메모 상태
  const [obsTags, setObsTags] = useState<string[]>([]);
  const [obsMemo, setObsMemo] = useState<string>("");
  const [isSavingObs, setIsSavingObs] = useState<boolean>(false);

  // 피드백 상세(불일치 사유 입력) 드로어 상태
  const [activeFeedbackEditor, setActiveFeedbackEditor] = useState<{
    scope: FeedbackScope;
    key: string;
    label: string;
    verdict: DiagnosisVerdict;
    reason: DisagreementReason;
    comment: string;
    snapshotMetrics?: Record<string, any>;
  } | null>(null);
  const [isSavingFeedback, setIsSavingFeedback] = useState<boolean>(false);

  // 노드별 손글씨·오답 증거 펼침 캐시
  const [expandedNodeId, setExpandedNodeId] = useState<string | null>(null);
  const [evidenceCache, setEvidenceCache] = useState<Record<string, EvidenceQuestionItem[]>>({});
  const [loadingEvidenceNodeId, setLoadingEvidenceNodeId] = useState<string | null>(null);

  // 문항 정답·오류 현장 제보 모달/인라인 폼
  const [reportingQuestion, setReportingQuestion] = useState<{
    questionId: string;
    currentAnswer: string;
    issueType: FieldIssueType;
    suggestedAnswer: string;
    reportNote: string;
  } | null>(null);
  const [isSubmittingReport, setIsSubmittingReport] = useState<boolean>(false);

  const showToast = (msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg((prev) => (prev === msg ? null : prev)), 3500);
  };

  const buildAuthHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    try {
      const { data } = await supabase.auth.getSession();
      if (data.session?.access_token) {
        headers.Authorization = `Bearer ${data.session.access_token}`;
      }
    } catch {}
    return headers;
  }, []);

  const fetchProfile = useCallback(
    async (days: number, incDiag: boolean, forceRefresh = false) => {
      if (forceRefresh) setIsRefreshing(true);
      else setIsLoading(true);
      setErrorMsg(null);
      try {
        const headers = await buildAuthHeaders();
        const url = `/api/student-profile-diagnosis?studentId=${encodeURIComponent(
          studentId
        )}&lookbackDays=${days}&includeDiagnostic=${incDiag ? "1" : "0"}${
          forceRefresh ? "&refresh=1" : ""
        }`;
        const res = await fetch(url, { headers });
        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.error || "진단 프로필을 불러오지 못했습니다.");
        }
        setMigrationApplied(Boolean(data.migrationApplied));
        setSummary(data.summary || null);
        const loadedNodes: StudentNodeMasteryItem[] = data.nodes || [];
        setNodes(loadedNodes);
        setFeedbacks(data.feedbacks || []);
        setValidationMetrics(data.validationMetrics || null);
        setObsTags(Array.isArray(data.summary?.teacher_observation_tags) ? data.summary.teacher_observation_tags : []);
        setObsMemo(String(data.summary?.teacher_observation_memo || ""));

        // 반복 취약 유형이 0건이면 자동으로 관찰 필요 또는 전체 탭으로 초기 전환
        const weakCnt = loadedNodes.filter((n) => n.diagnosis_status === "WEAK").length;
        const watchCnt = loadedNodes.filter((n) => n.diagnosis_status === "WATCH").length;
        if (weakCnt === 0) {
          setStatusFilter(watchCnt > 0 ? "WATCH" : "ALL");
        } else {
          setStatusFilter("WEAK");
        }
      } catch (err: any) {
        setErrorMsg(err?.message || "진단 데이터 조회 중 오류가 발생했습니다.");
      } finally {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    },
    [buildAuthHeaders, studentId]
  );

  useEffect(() => {
    fetchProfile(lookbackDays, includeDiagnostic, false);
  }, [fetchProfile, lookbackDays, includeDiagnostic]);

  // 수식 렌더링 보조 (MathJax가 로드되어 있을 경우)
  useEffect(() => {
    if (!expandedNodeId) return;
    const timer = setTimeout(() => {
      const mj = (window as any).MathJax;
      if (mj?.typesetPromise) {
        mj.typesetPromise().catch(() => {});
      }
    }, 120);
    return () => clearTimeout(timer);
  }, [expandedNodeId, evidenceCache]);

  const feedbackByTarget = useMemo(() => {
    const map = new Map<string, DiagnosisFeedbackItem>();
    feedbacks.forEach((f) => {
      const k = `${f.target_scope}::${f.target_key}`;
      if (!map.has(k)) map.set(k, f);
    });
    return map;
  }, [feedbacks]);

  const submitVerdict = async (opts: {
    scope: FeedbackScope;
    key: string;
    label: string;
    verdict: DiagnosisVerdict;
    reason?: DisagreementReason | null;
    comment?: string | null;
    snapshotMetrics?: Record<string, any>;
  }) => {
    if (!migrationApplied) {
      alert("검증 피드백을 저장하려면 Supabase SQL Editor에 20번 마이그레이션(stage0_student_profile_diagnosis.sql)을 먼저 적용해 주세요.");
      return;
    }
    setIsSavingFeedback(true);
    try {
      const headers = await buildAuthHeaders();
      const res = await fetch("/api/student-profile-diagnosis", {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "save_feedback",
          studentId,
          targetScope: opts.scope,
          targetKey: opts.key,
          targetLabel: opts.label,
          verdict: opts.verdict,
          disagreementReason: opts.reason || null,
          teacherComment: opts.comment || null,
          snapshotMetrics: opts.snapshotMetrics || {},
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "피드백 저장 실패");
      }
      setFeedbacks(data.feedbacks || []);
      if (data.validationMetrics) setValidationMetrics(data.validationMetrics);
      setActiveFeedbackEditor(null);
      showToast("✅ 선생님 검증 의견이 반영되었습니다.");
    } catch (err: any) {
      alert(err?.message || "피드백 저장 중 오류가 발생했습니다.");
    } finally {
      setIsSavingFeedback(false);
    }
  };

  const handleVerdictButtonClick = (
    scope: FeedbackScope,
    key: string,
    label: string,
    verdict: DiagnosisVerdict,
    snapshotMetrics?: Record<string, any>
  ) => {
    if (verdict === "ACCURATE") {
      void submitVerdict({ scope, key, label, verdict: "ACCURATE", snapshotMetrics });
      return;
    }
    const prev = feedbackByTarget.get(`${scope}::${key}`);
    setActiveFeedbackEditor({
      scope,
      key,
      label,
      verdict,
      reason: (prev?.disagreement_reason as DisagreementReason) || "CALCULATION_SLIP_NOT_CONCEPT",
      comment: prev?.teacher_comment || "",
      snapshotMetrics,
    });
  };

  const handleSaveObservation = async () => {
    if (!migrationApplied) {
      alert("관찰 태그를 저장하려면 Supabase에 20번 마이그레이션(stage0_student_profile_diagnosis.sql)을 먼저 적용해 주세요.");
      return;
    }
    setIsSavingObs(true);
    try {
      const headers = await buildAuthHeaders();
      const res = await fetch("/api/student-profile-diagnosis", {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "save_observation",
          studentId,
          tags: obsTags,
          memo: obsMemo,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "관찰 메모 저장 실패");
      }
      setSummary((prev) =>
        prev
          ? {
              ...prev,
              teacher_observation_tags: data.tags,
              teacher_observation_memo: data.memo,
              observation_updated_by_name: data.updatedByName,
              observation_updated_at: data.updatedAt,
            }
          : prev
      );
      showToast("✅ 선생님 관찰 태그와 메모가 저장되었습니다.");
    } catch (err: any) {
      alert(err?.message || "저장 중 오류가 발생했습니다.");
    } finally {
      setIsSavingObs(false);
    }
  };

  const toggleExpandEvidence = async (node: StudentNodeMasteryItem) => {
    if (expandedNodeId === node.node_id) {
      setExpandedNodeId(null);
      return;
    }
    setExpandedNodeId(node.node_id);
    if (evidenceCache[node.node_id] || !node.evidence_question_ids?.length) return;

    setLoadingEvidenceNodeId(node.node_id);
    try {
      const headers = await buildAuthHeaders();
      const qStr = node.evidence_question_ids.join(",");
      const res = await fetch(
        `/api/student-profile-diagnosis?mode=evidence&studentId=${encodeURIComponent(
          studentId
        )}&questionIds=${encodeURIComponent(qStr)}`,
        { headers }
      );
      const data = await res.json();
      if (res.ok && data.success) {
        setEvidenceCache((prev) => ({ ...prev, [node.node_id]: data.items || [] }));
      }
    } catch {
      // ignore
    } finally {
      setLoadingEvidenceNodeId(null);
    }
  };

  const handleSubmitQuestionIssue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reportingQuestion) return;
    if (!migrationApplied) {
      alert("문항 오류 제보를 저장하려면 Supabase에 20번 마이그레이션(stage0_student_profile_diagnosis.sql)을 먼저 적용해 주세요.");
      return;
    }
    setIsSubmittingReport(true);
    try {
      const headers = await buildAuthHeaders();
      const res = await fetch("/api/student-profile-diagnosis", {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "report_question_issue",
          studentId,
          questionId: reportingQuestion.questionId,
          issueType: reportingQuestion.issueType,
          currentDbAnswer: reportingQuestion.currentAnswer,
          suggestedAnswer: reportingQuestion.suggestedAnswer,
          reportNote: reportingQuestion.reportNote,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "문항 오류 제보 실패");
      }
      // 캐시 내 제보 카운트 즉시 +1
      if (expandedNodeId && evidenceCache[expandedNodeId]) {
        setEvidenceCache((prev) => ({
          ...prev,
          [expandedNodeId]: prev[expandedNodeId].map((it) =>
            it.question_id === reportingQuestion.questionId
              ? { ...it, open_dispute_count: (it.open_dispute_count || 0) + 1 }
              : it
          ),
        }));
      }
      setReportingQuestion(null);
      showToast("🚩 문항 오류 제보가 출판·검수 대기열에 등록되었습니다.");
    } catch (err: any) {
      alert(err?.message || "제보 등록 중 오류가 발생했습니다.");
    } finally {
      setIsSubmittingReport(false);
    }
  };

  const countsByStatus = useMemo(() => {
    const trackFiltered =
      trackFilter === "ALL" ? nodes : nodes.filter((n) => n.domain_track === trackFilter);
    return {
      WEAK: trackFiltered.filter((n) => n.diagnosis_status === "WEAK").length,
      WATCH: trackFiltered.filter((n) => n.diagnosis_status === "WATCH").length,
      STRONG: trackFiltered.filter((n) =>
        ["MASTERED", "STABLE"].includes(n.diagnosis_status)
      ).length,
      HOLD: trackFiltered.filter((n) => n.diagnosis_status === "HOLD_LOW_SAMPLE").length,
      ALL: trackFiltered.length,
    };
  }, [nodes, trackFilter]);

  const filteredNodes = useMemo(() => {
    return nodes.filter((n) => {
      if (trackFilter !== "ALL" && n.domain_track !== trackFilter) return false;
      if (statusFilter === "WEAK") return n.diagnosis_status === "WEAK";
      if (statusFilter === "WATCH") return n.diagnosis_status === "WATCH";
      if (statusFilter === "STRONG") return ["MASTERED", "STABLE"].includes(n.diagnosis_status);
      if (statusFilter === "HOLD") return n.diagnosis_status === "HOLD_LOW_SAMPLE";
      return true;
    });
  }, [nodes, statusFilter, trackFilter]);

  if (isLoading) {
    return (
      <div className="py-16 text-center text-slate-500 font-bold text-sm">
        기존 시험·과제 채점 기호와 문항 난이도를 바탕으로 {studentName} 학생의 학습 프로필을 집계하고 있습니다...
      </div>
    );
  }

  if (errorMsg || !summary) {
    return (
      <div className="p-8 bg-rose-50 border border-rose-200 rounded-xl text-center">
        <p className="text-sm font-bold text-rose-700 mb-3">
          {errorMsg || "프로필 데이터를 계산할 수 없습니다."}
        </p>
        <button
          onClick={() => fetchProfile(lookbackDays, includeDiagnostic, true)}
          className="px-4 py-2 bg-rose-600 text-white rounded-lg text-xs font-bold hover:bg-rose-700"
        >
          다시 시도
        </button>
      </div>
    );
  }

  const overallFeedback = feedbackByTarget.get("OVERALL::OVERALL");
  const confidenceMeta =
    summary.profile_confidence === "CONFIDENT"
      ? {
          label: "표본 충분 (40문항+)",
          cls: "bg-emerald-100 text-emerald-800 border-emerald-200",
        }
      : summary.profile_confidence === "PROVISIONAL"
      ? {
          label: "잠정 진단 (15~39문항)",
          cls: "bg-amber-100 text-amber-800 border-amber-200",
        }
      : {
          label: "표본 부족 (15문항 미만 · 참고용)",
          cls: "bg-slate-100 text-slate-600 border-slate-200",
        };

  return (
    <div className="space-y-5 animate-[fadeIn_0.2s_ease-out]">
      {toastMsg && (
        <div className="fixed bottom-6 right-6 z-[9999] bg-slate-900 text-white px-4 py-2.5 rounded-xl shadow-xl text-xs font-bold">
          {toastMsg}
        </div>
      )}

      {!migrationApplied && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-xs font-bold text-amber-800 flex flex-wrap items-center justify-between gap-2">
          <span>
            ⚡ 현재 기존 답안 테이블에서 실시간 계산 모드로 표시 중입니다. 선생님 검증 의견·관찰 태그·문항 오류 제보를 DB에 영구 저장하려면 Supabase에{" "}
            <code className="bg-white px-1.5 py-0.5 rounded border border-amber-300">
              supabase/stage0_student_profile_diagnosis.sql
            </code>
            을 적용해 주세요.
          </span>
        </div>
      )}

      {/* 1. 상단 컨트롤 & 교직원 전용 배너 */}
      <div className="bg-slate-900 text-white rounded-2xl p-5 shadow-sm flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="bg-indigo-500/30 border border-indigo-400/40 text-indigo-200 text-[11px] font-bold px-2.5 py-0.5 rounded-full">
              🔒 선생님 전용 0단계 검증 (학생·학부모 비공개)
            </span>
            <span className={`text-[11px] font-bold px-2.5 py-0.5 rounded-full border ${confidenceMeta.cls}`}>
              {confidenceMeta.label} · 총 {summary.total_attempts}문항 분석
            </span>
            {validationMetrics && validationMetrics.total_feedback_count > 0 && (
              <span className="bg-emerald-500/20 border border-emerald-400/30 text-emerald-200 text-[11px] font-bold px-2.5 py-0.5 rounded-full">
                학원 누적 진단 합의율 {validationMetrics.weighted_agreement_pct ?? 0}% (검증 {validationMetrics.validated_student_count}명 · 총 {validationMetrics.total_feedback_count}건)
              </span>
            )}
          </div>
          <h2 className="text-base font-bold tracking-tight">
            {studentName} 학생 학습 지문(프로필) 및 반복 패턴 진단
          </h2>
          <p className="text-xs text-slate-300">
            AI 추측 문장 없이 실제 채점 기호(<code className="text-amber-300">O · RO · TO · TX · TC · X · B</code>)와 문항 보정 난이도만으로 계산했습니다.{" "}
            <strong className="text-white">3회 이상 반복된 오답만 취약으로 판정</strong>합니다.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <label
            className={`flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-bold cursor-pointer select-none transition-colors ${
              includeDiagnostic
                ? "bg-emerald-500/25 border-emerald-400 text-emerald-100"
                : "bg-slate-800 border-slate-700 text-slate-300 hover:border-slate-500"
            }`}
            title="체크하면 입학테스트·진단평가 답안도 프로필과 유형 숙달도 집계에 포함합니다 (신규 입학생 초기 진단 시 유용)"
          >
            <input
              type="checkbox"
              checked={includeDiagnostic}
              onChange={(e) => setIncludeDiagnostic(e.target.checked)}
              className="w-3.5 h-3.5 rounded accent-emerald-500 cursor-pointer"
            />
            <span>{includeDiagnostic ? "입학·진단평가 포함 중" : "입학·진단평가 포함"}</span>
          </label>
          <select
            value={lookbackDays}
            onChange={(e) => setLookbackDays(Number(e.target.value))}
            className="bg-slate-800 border border-slate-700 text-white text-xs font-bold rounded-lg px-3 py-2 focus:outline-none focus:border-indigo-400"
          >
            <option value={30}>최근 1개월 (30일)</option>
            <option value={120}>최근 4개월 (120일)</option>
            <option value={365}>최근 1년 (365일)</option>
          </select>
          <button
            onClick={() => fetchProfile(lookbackDays, includeDiagnostic, true)}
            disabled={isRefreshing}
            className="bg-white/10 hover:bg-white/20 border border-white/20 text-white text-xs font-bold px-3.5 py-2 rounded-lg transition-colors disabled:opacity-50"
          >
            {isRefreshing ? "집계 중..." : "🔄 지금 재집계"}
          </button>
        </div>
      </div>

      {/* 2. 종합 "이 진단 맞나요?" 검증 바 */}
      <div className="bg-indigo-50/70 border border-indigo-200 rounded-xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <div className="text-xs font-bold text-indigo-950 flex items-center gap-2">
            <span>🩺 선생님 검증: 아래 요약된 {studentName} 학생의 강약점과 풀이 습관이 실제 수업 모습과 맞나요?</span>
            {overallFeedback && (
              <span className="text-[11px] font-bold text-indigo-600 bg-white px-2 py-0.5 rounded border border-indigo-200">
                최근 기록: {overallFeedback.instructor_name} 선생님 ({new Date(overallFeedback.updated_at).toLocaleDateString("ko-KR")})
              </span>
            )}
          </div>
          {overallFeedback?.disagreement_reason && (
            <p className="text-[11px] font-bold text-rose-600 mt-1">
              사유: {DISAGREEMENT_REASON_LABELS[overallFeedback.disagreement_reason] || overallFeedback.disagreement_reason}
              {overallFeedback.teacher_comment ? ` — "${overallFeedback.teacher_comment}"` : ""}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {(["ACCURATE", "PARTIAL", "INACCURATE"] as DiagnosisVerdict[]).map((v) => {
            const isSelected = overallFeedback?.verdict === v;
            return (
              <button
                key={v}
                onClick={() =>
                  handleVerdictButtonClick("OVERALL", "OVERALL", `${studentName} 종합 프로필`, v, {
                    total_attempts: summary.total_attempts,
                    first_try_rate: summary.first_try_rate,
                    hint_dependency_rate: summary.hint_dependency_rate,
                    self_recovery_rate: summary.self_recovery_rate,
                  })
                }
                className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                  isSelected ? VERDICT_META[v].activeClass : VERDICT_META[v].idleClass
                }`}
              >
                {VERDICT_META[v].short}
              </button>
            );
          })}
        </div>
      </div>

      {/* 불일치/부분일치 사유 입력 인라인 패널 */}
      {activeFeedbackEditor && (
        <div className="bg-white border-2 border-amber-300 rounded-xl p-4 shadow-md space-y-3">
          <div className="flex justify-between items-center">
            <h4 className="text-xs font-bold text-slate-800">
              📝 [{activeFeedbackEditor.label}] 진단 보정 사유를 선택해 주세요 ({VERDICT_META[activeFeedbackEditor.verdict].short})
            </h4>
            <button
              onClick={() => setActiveFeedbackEditor(null)}
              className="text-xs font-bold text-slate-400 hover:text-slate-600"
            >
              닫기 ✕
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {(Object.keys(DISAGREEMENT_REASON_LABELS) as DisagreementReason[]).map((rk) => (
              <button
                key={rk}
                type="button"
                onClick={() => setActiveFeedbackEditor({ ...activeFeedbackEditor, reason: rk })}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                  activeFeedbackEditor.reason === rk
                    ? "bg-amber-600 text-white border-amber-600"
                    : "bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100"
                }`}
              >
                {DISAGREEMENT_REASON_LABELS[rk]}
              </button>
            ))}
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={activeFeedbackEditor.comment}
              onChange={(e) =>
                setActiveFeedbackEditor({ ...activeFeedbackEditor, comment: e.target.value })
              }
              placeholder="선택 사항: 실제 수업에서 관찰한 원인이나 보정 메모 (예: 통분 개념은 아는데 구구단 7단 실수)"
              className="flex-1 px-3 py-2 rounded-lg border border-slate-300 text-xs font-medium focus:outline-none focus:border-amber-500"
            />
            <button
              type="button"
              disabled={isSavingFeedback}
              onClick={() =>
                submitVerdict({
                  scope: activeFeedbackEditor.scope,
                  key: activeFeedbackEditor.key,
                  label: activeFeedbackEditor.label,
                  verdict: activeFeedbackEditor.verdict,
                  reason: activeFeedbackEditor.reason,
                  comment: activeFeedbackEditor.comment,
                  snapshotMetrics: activeFeedbackEditor.snapshotMetrics,
                })
              }
              className="px-4 py-2 bg-slate-900 text-white rounded-lg text-xs font-bold hover:bg-slate-800 disabled:opacity-50 shrink-0"
            >
              {isSavingFeedback ? "저장 중..." : "검증 의견 저장"}
            </button>
          </div>
        </div>
      )}

      {/* 3. 4대 핵심 학습 태도·역량 카드 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3.5">
        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-bold text-slate-500 mb-1">초시 자력 정답률 → 최종 해결률</div>
          <div className="flex items-baseline gap-1.5">
            <span className="text-2xl font-bold text-slate-900">{summary.first_try_rate}%</span>
            <span className="text-xs font-bold text-slate-400">→</span>
            <span className="text-lg font-bold text-emerald-600">{summary.final_resolve_rate}%</span>
          </div>
          <div className="text-[11px] font-bold text-slate-500 mt-1.5">
            풀이 문항 기대 정답률 평균 {summary.avg_expected_rate}% · 실력지수 θ{" "}
            {summary.theta_logit >= 0 ? `+${summary.theta_logit}` : summary.theta_logit}
          </div>
        </div>

        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-bold text-slate-500 mb-1">오답 자력 교정력 (RO)</div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold text-blue-700">{summary.self_recovery_rate}%</span>
            <span className="text-xs font-bold text-slate-500">
              ({summary.self_fixed_ro_count} / {summary.first_wrong_count}문항)
            </span>
          </div>
          <div className="text-[11px] font-bold text-slate-500 mt-1.5">
            초시 오답 중 힌트·선생님 도움 없이 스스로 다시 풀어 맞힌 비율
          </div>
        </div>

        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-bold text-slate-500 mb-1">힌트 의존도 · 소화 성공률 (TO/TX)</div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold text-amber-600">{summary.hint_dependency_rate}%</span>
            <span className="text-xs font-bold text-slate-500">
              (소화율 {summary.hint_effectiveness_rate !== null ? `${summary.hint_effectiveness_rate}%` : "-"})
            </span>
          </div>
          <div className="text-[11px] font-bold text-slate-500 mt-1.5">
            힌트 후 정답(TO) {summary.hint_helped_to_count}건 · 힌트 후 오답(TX) {summary.hint_failed_tx_count}건
          </div>
        </div>

        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-bold text-slate-500 mb-1">선생님 직접 지도(TC) · 백지(B)</div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold text-purple-700">{summary.teacher_intervention_rate}%</span>
            <span className="text-xs font-bold text-rose-600">
              백지 {summary.blank_b_count}건 ({summary.blank_giveup_rate}%)
            </span>
          </div>
          <div className="text-[11px] font-bold text-slate-500 mt-1.5">
            선생님과 고침(TC) {summary.teacher_coached_tc_count}건 · 미해결 오답(X) {summary.unresolved_x_count}건
          </div>
        </div>
      </div>

      {/* 4. 반복 오답 습관 & 선생님 관찰 태그 (2열 배치) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* 좌측: 자동 감지된 반복 오답·태도 습관 */}
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
              <span className="w-1.5 h-4 bg-amber-500 rounded-full"></span>
              반복 감지된 풀이·오답 습관 (3회 이상 반복 근거)
            </h3>
            <div className="flex flex-wrap gap-1.5 text-[11px] font-bold text-slate-500">
              <span className="bg-slate-100 px-2 py-0.5 rounded">
                도형·시각 {summary.visual_first_try_rate !== null ? `${summary.visual_first_try_rate}%` : "-"} vs 일반{" "}
                {summary.non_visual_first_try_rate !== null ? `${summary.non_visual_first_try_rate}%` : "-"}
              </span>
              <span className="bg-slate-100 px-2 py-0.5 rounded">
                쉬운 문항 실수율 {summary.easy_slip_rate !== null ? `${summary.easy_slip_rate}%` : "-"}
              </span>
              <span className="bg-slate-100 px-2 py-0.5 rounded">
                고난도(상·최상) 초시 {summary.hard_first_try_rate !== null ? `${summary.hard_first_try_rate}%` : "-"}
              </span>
            </div>
          </div>

          {(!summary.habit_tags || summary.habit_tags.length === 0) ? (
            <div className="bg-slate-50 border border-slate-100 rounded-lg p-4 text-xs font-bold text-slate-500">
              뚜렷하게 편향된 위험 오답 습관(3회 이상 반복된 덜컥 실수·힌트 과의존·백지 포기 등)이 아직 감지되지 않았습니다.
            </div>
          ) : (
            <div className="space-y-2">
              {summary.habit_tags.map((habit) => {
                const fb = feedbackByTarget.get(`ERROR_HABIT::${habit.code}`);
                const tone =
                  habit.severity === "ALERT"
                    ? "bg-rose-50/70 border-rose-200 text-rose-900"
                    : habit.severity === "GOOD"
                    ? "bg-emerald-50/70 border-emerald-200 text-emerald-900"
                    : "bg-amber-50/70 border-amber-200 text-amber-900";
                return (
                  <div
                    key={habit.code}
                    className={`border rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 ${tone}`}
                  >
                    <div>
                      <div className="text-xs font-bold">{habit.title}</div>
                      <div className="text-[11px] font-medium opacity-85 mt-0.5">{habit.evidence}</div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {(["ACCURATE", "PARTIAL", "INACCURATE"] as DiagnosisVerdict[]).map((v) => {
                        const sel = fb?.verdict === v;
                        return (
                          <button
                            key={v}
                            onClick={() =>
                              handleVerdictButtonClick("ERROR_HABIT", habit.code, habit.title, v, {
                                evidence: habit.evidence,
                              })
                            }
                            className={`px-2 py-1 rounded text-[11px] font-bold border transition-colors ${
                              sel ? VERDICT_META[v].activeClass : "bg-white/90 text-slate-600 border-slate-200 hover:bg-white"
                            }`}
                          >
                            {v === "ACCURATE" ? "맞아요" : v === "PARTIAL" ? "일부" : "달라요"}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 우측: 선생님 직접 관찰 태그 & 메모 (AI가 절대 만들 수 없는 핵심 데이터) */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-4 flex flex-col justify-between gap-3">
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                <span className="w-1.5 h-4 bg-indigo-500 rounded-full"></span>
                선생님 수업 관찰 태그 & 메모
              </h3>
              {summary.observation_updated_by_name && (
                <span className="text-[11px] font-bold text-slate-400">
                  {summary.observation_updated_by_name} 선생님 기록
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-500 font-medium">
              숫자만으로 알 수 없는 아이의 성향을 체크해 두시면 추후 학부모 리포트 초안과 맞춤 힌트 기준으로 활용됩니다.
            </p>
            <div className="flex flex-wrap gap-1.5">
              {TEACHER_OBSERVATION_TAG_PRESETS.map((tag) => {
                const active = obsTags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={() =>
                      setObsTags((prev) =>
                        prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]
                      )
                    }
                    className={`px-2.5 py-1 rounded-full text-[11px] font-bold border transition-colors ${
                      active
                        ? "bg-indigo-600 text-white border-indigo-600 shadow-sm"
                        : "bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100"
                    }`}
                  >
                    {active ? `✓ ${tag}` : `+ ${tag}`}
                  </button>
                );
              })}
            </div>
            <textarea
              rows={2}
              value={obsMemo}
              onChange={(e) => setObsMemo(e.target.value)}
              placeholder="예: 식은 잘 세우는데 서술형 풀이 쓰는 걸 귀찮아함 / 칭찬해주면 어려운 문제도 끝까지 붙잡음"
              className="w-full px-3 py-2 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 focus:outline-none focus:border-indigo-500 resize-none"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleSaveObservation}
              disabled={isSavingObs}
              className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-lg shadow-sm disabled:opacity-50"
            >
              {isSavingObs ? "저장 중..." : "관찰 기록 저장"}
            </button>
          </div>
        </div>
      </div>

      {/* 5. 교과·사고력 유형별 숙달도 + 손글씨 오답 증거 + 현장 문항 오류 제보 */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-4 border-b border-slate-200 bg-slate-50/70 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: "WEAK", label: `🚨 반복 취약 (${countsByStatus.WEAK})` },
                { id: "WATCH", label: `👀 관찰 필요 (${countsByStatus.WATCH})` },
                { id: "STRONG", label: `✅ 안정·우수 (${countsByStatus.STRONG})` },
                { id: "HOLD", label: `⏳ 판정 보류 (${countsByStatus.HOLD})` },
                { id: "ALL", label: `전체 (${countsByStatus.ALL})` },
              ] as { id: StatusFilter; label: string }[]
            ).map((tab) => (
              <button
                key={tab.id}
                onClick={() => setStatusFilter(tab.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                  statusFilter === tab.id
                    ? "bg-slate-900 text-white border-slate-900"
                    : "bg-white text-slate-600 border-slate-200 hover:bg-slate-100"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            {(
              [
                { id: "ALL", label: "교과+사고력 전체" },
                { id: "CURRICULUM", label: "교과 단원" },
                { id: "THINKING", label: "사고력 98유형" },
              ] as { id: TrackFilter; label: string }[]
            ).map((tr) => (
              <button
                key={tr.id}
                onClick={() => setTrackFilter(tr.id)}
                className={`px-2.5 py-1 rounded-md text-[11px] font-bold border transition-colors ${
                  trackFilter === tr.id
                    ? "bg-blue-600 text-white border-blue-600"
                    : "bg-white text-slate-500 border-slate-200 hover:bg-slate-100"
                }`}
              >
                {tr.label}
              </button>
            ))}
          </div>
        </div>

        {filteredNodes.length === 0 ? (
          <div className="py-12 text-center text-xs font-bold text-slate-400">
            선택한 조건에 해당하는 유형이 없습니다.
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {filteredNodes.map((node) => {
              const stMeta = STATUS_META[node.diagnosis_status];
              const fb = feedbackByTarget.get(`NODE_MASTERY::${node.node_id}`);
              const isExpanded = expandedNodeId === node.node_id;
              const evItems = evidenceCache[node.node_id] || [];
              const hasWrongEvidence = (node.evidence_question_ids?.length || 0) > 0;

              return (
                <div key={node.node_id} className="p-4 hover:bg-slate-50/50 transition-colors">
                  <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
                    {/* 좌측: 유형명 및 숙달 지표 */}
                    <div className="space-y-1.5 min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded border ${
                            node.domain_track === "THINKING"
                              ? "bg-violet-50 text-violet-700 border-violet-200"
                              : "bg-blue-50 text-blue-700 border-blue-200"
                          }`}
                        >
                          {node.domain_track === "THINKING" ? "사고력" : "교과"}
                        </span>
                        <span className={`text-[10px] font-bold px-2 py-0.5 rounded border ${stMeta.badgeClass}`}>
                          {stMeta.label}
                        </span>
                        <span className="text-xs font-bold text-slate-400 truncate">{node.unit_title}</span>
                      </div>

                      <div className="flex flex-wrap items-baseline gap-2">
                        <h4 className="text-sm font-bold text-slate-800">{node.node_title}</h4>
                        {node.prerequisite_title && (
                          <span className="text-[11px] font-bold text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-100">
                            선수 연결: {node.prerequisite_title}
                          </span>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-bold text-slate-600">
                        <span className="flex items-center gap-1.5">
                          <span>난이도 보정 숙달도</span>
                          <strong className="text-slate-900">{node.mastery_score}점</strong>
                          <span className="w-16 h-2 bg-slate-200 rounded-full overflow-hidden inline-block align-middle">
                            <span
                              className={`block h-full ${stMeta.barClass}`}
                              style={{ width: `${Math.min(100, Math.max(4, node.mastery_score))}%` }}
                            />
                          </span>
                        </span>
                        <span>
                          초시 정답 {node.first_try_rate}% ({node.first_try_correct_count}/{node.attempt_count}문항 · 문항기대 {node.avg_expected_rate}%)
                        </span>
                        {node.trend_delta !== null && (
                          <span
                            className={
                              node.trend_delta > 0
                                ? "text-emerald-600"
                                : node.trend_delta < 0
                                ? "text-rose-600"
                                : "text-slate-400"
                            }
                          >
                            최근30일 {node.trend_delta > 0 ? `▲ +${node.trend_delta}%p` : node.trend_delta < 0 ? `▼ ${node.trend_delta}%p` : "보합"}
                          </span>
                        )}
                        <span className="text-slate-400 text-[11px]">
                          오답내역: RO {node.ro_count} · TO {node.to_count} · TX {node.tx_count} · TC {node.tc_count} · 미해결 {node.x_b_count} (최근 풀이 {daysAgoLabel(node.last_practiced_at)})
                        </span>
                      </div>

                      {fb?.disagreement_reason && (
                        <div className="text-[11px] font-bold text-amber-700">
                          선생님 보정 메모: {DISAGREEMENT_REASON_LABELS[fb.disagreement_reason]}
                          {fb.teacher_comment ? ` — "${fb.teacher_comment}"` : ""}
                        </div>
                      )}
                    </div>

                    {/* 우측: 손글씨 증거 열람 + 이 진단 맞나요? */}
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      {hasWrongEvidence && (
                        <button
                          type="button"
                          onClick={() => toggleExpandEvidence(node)}
                          className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                            isExpanded
                              ? "bg-slate-800 text-white border-slate-800"
                              : "bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100"
                          }`}
                        >
                          ✍️ 손글씨·오답 증거 ({node.evidence_question_ids.length}){isExpanded ? " ▲" : " ▼"}
                        </button>
                      )}

                      {node.diagnosis_status !== "HOLD_LOW_SAMPLE" &&
                        (["ACCURATE", "PARTIAL", "INACCURATE"] as DiagnosisVerdict[]).map((v) => {
                          const sel = fb?.verdict === v;
                          return (
                            <button
                              key={v}
                              type="button"
                              onClick={() =>
                                handleVerdictButtonClick(
                                  "NODE_MASTERY",
                                  node.node_id,
                                  `${node.node_title} (${stMeta.label})`,
                                  v,
                                  {
                                    attempt_count: node.attempt_count,
                                    wrong_count: node.wrong_count,
                                    first_try_rate: node.first_try_rate,
                                    mastery_score: node.mastery_score,
                                    diagnosis_status: node.diagnosis_status,
                                  }
                                )
                              }
                              className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                                sel ? VERDICT_META[v].activeClass : VERDICT_META[v].idleClass
                              }`}
                            >
                              {v === "ACCURATE" ? "👍 맞아요" : v === "PARTIAL" ? "△ 일부" : "✕ 달라요"}
                            </button>
                          );
                        })}
                    </div>
                  </div>

                  {/* 펼쳐진 손글씨·오답 문항 증거 패널 */}
                  {isExpanded && (
                    <div className="mt-3 pt-3 border-t border-slate-200 space-y-3">
                      {loadingEvidenceNodeId === node.node_id ? (
                        <div className="py-6 text-center text-xs font-bold text-slate-400">
                          학생의 실제 오답 문항과 손글씨 답안을 불러오는 중입니다...
                        </div>
                      ) : evItems.length === 0 ? (
                        <div className="py-4 text-center text-xs font-bold text-slate-400">
                          조회 가능한 오답 상세 기록이 없습니다.
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                          {evItems.map((ev) => {
                            const cleanImg = ev.image_url ? getCleanUrl(ev.image_url) : "";
                            const isReportingThis = reportingQuestion?.questionId === ev.question_id;
                            return (
                              <div
                                key={ev.question_id}
                                className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 flex flex-col justify-between gap-3"
                              >
                                <div className="space-y-2">
                                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-bold">
                                      <span className="bg-white border border-slate-200 text-slate-700 px-2 py-0.5 rounded">
                                        {ev.book_name || "문항"} {ev.page_number ? `p.${ev.page_number}` : ""}{" "}
                                        {ev.question_number ? `${ev.question_number}번` : ""}
                                      </span>
                                      {ev.difficulty && (
                                        <span className="bg-slate-200/70 text-slate-700 px-1.5 py-0.5 rounded">
                                          난이도 {ev.difficulty}
                                        </span>
                                      )}
                                      {ev.grading_code && (
                                        <span className="bg-rose-100 text-rose-700 border border-rose-200 px-2 py-0.5 rounded">
                                          채점기호: {ev.grading_code}
                                        </span>
                                      )}
                                      {ev.open_dispute_count > 0 && (
                                        <span className="bg-amber-100 text-amber-800 border border-amber-300 px-2 py-0.5 rounded">
                                          🚩 출판팀 검수 대기 ({ev.open_dispute_count}건)
                                        </span>
                                      )}
                                    </div>

                                    <button
                                      type="button"
                                      onClick={() =>
                                        setReportingQuestion(
                                          isReportingThis
                                            ? null
                                            : {
                                                questionId: ev.question_id,
                                                currentAnswer: ev.official_answer || ev.answer,
                                                issueType: "WRONG_ANSWER",
                                                suggestedAnswer: "",
                                                reportNote: "",
                                              }
                                        )
                                      }
                                      className="text-[11px] font-bold text-rose-600 hover:text-rose-700 bg-white border border-rose-200 px-2 py-0.5 rounded hover:bg-rose-50"
                                    >
                                      🚩 정답·문항 오류 제보
                                    </button>
                                  </div>

                                  {/* 문항 지문 및 도형 */}
                                  <div
                                    className="text-xs text-slate-800 font-medium bg-white border border-slate-200 rounded-lg p-2.5 leading-relaxed max-h-36 overflow-y-auto"
                                    dangerouslySetInnerHTML={{ __html: formatMathTextForWeb(ev.question) }}
                                  />
                                  {cleanImg && (
                                    <div className="bg-white border border-slate-200 rounded-lg p-2 flex justify-center">
                                      <img
                                        src={cleanImg}
                                        alt="문항 이미지"
                                        className="max-h-36 object-contain"
                                      />
                                    </div>
                                  )}

                                  <div className="text-[11px] font-bold text-slate-600 flex flex-wrap items-center justify-between gap-2 bg-white px-2.5 py-1.5 rounded border border-slate-200">
                                    <span>
                                      현재 DB 정답:{" "}
                                      <strong className="text-emerald-700">{ev.official_answer || ev.answer || "-"}</strong>
                                      {ev.answer_verification_status === "MATCH_EXACT" ||
                                      ev.answer_verification_status === "MATCH_EQUIVALENT" ||
                                      ev.answer_verification_status === "HUMAN_RESOLVED" ? (
                                        <span className="ml-1.5 text-emerald-600">(검증됨)</span>
                                      ) : (
                                        <span className="ml-1.5 text-slate-400">(현장 미검증)</span>
                                      )}
                                    </span>
                                    {ev.source_label && <span className="text-slate-400">{ev.source_label}</span>}
                                  </div>

                                  {/* 학생 손글씨 이미지 또는 입력 오답 */}
                                  <div className="bg-amber-50/60 border border-amber-200 rounded-lg p-2.5 space-y-2">
                                    <div className="text-[11px] font-bold text-amber-900">
                                      학생 제출 답안 / 손글씨 증거
                                    </div>
                                    {ev.is_handwriting_image && ev.student_input ? (
                                      <div className="space-y-1">
                                        <div className="text-[10px] font-bold text-slate-500">최종 제출 손글씨</div>
                                        <div className="bg-white border border-amber-200 rounded p-1.5 flex justify-center">
                                          <img
                                            src={getCleanUrl(ev.student_input)}
                                            alt="학생 손글씨 풀이"
                                            className="max-h-48 object-contain mix-blend-multiply"
                                          />
                                        </div>
                                      </div>
                                    ) : (
                                      <div className="text-xs font-bold text-slate-700">
                                        최종 입력값:{" "}
                                        {ev.student_input && ev.student_input !== "미입력"
                                          ? ev.student_input
                                          : ev.grading_code === "X" || ev.grading_code === "RO" || ev.grading_code === "TO" || ev.grading_code === "TC"
                                          ? `오프라인·수동 채점 (${ev.grading_code})`
                                          : ev.student_input || "기록 없음"}
                                      </div>
                                    )}
                                    {ev.wrong_handwriting_images && ev.wrong_handwriting_images.length > 0 && (
                                      <div className="space-y-1.5 pt-1 border-t border-amber-200/70">
                                        <div className="text-[10px] font-bold text-rose-700">
                                          ✍️ 초시 오답 손글씨 기록 ({ev.wrong_handwriting_images.length}건)
                                        </div>
                                        <div className="grid grid-cols-1 gap-1.5">
                                          {ev.wrong_handwriting_images.map((wim, wIdx) => (
                                            <div
                                              key={wIdx}
                                              className="bg-white border border-rose-200 rounded p-1.5 flex flex-col items-center gap-1"
                                            >
                                              <img
                                                src={getCleanUrl(wim.image_src)}
                                                alt={`초시 오답 손글씨 ${wIdx + 1}`}
                                                className="max-h-48 object-contain mix-blend-multiply"
                                              />
                                              {wim.at && (
                                                <span className="text-[10px] text-slate-400 font-medium">
                                                  시도 시각: {new Date(wim.at).toLocaleString("ko-KR")}
                                                </span>
                                              )}
                                            </div>
                                          ))}
                                        </div>
                                      </div>
                                    )}
                                    {ev.wrong_attempts.length > 0 && (
                                      <div className="text-[11px] font-bold text-rose-700">
                                        초시 오답 이력: {ev.wrong_attempts.join(" → ")}
                                      </div>
                                    )}
                                    {ev.recognized_work_steps && (
                                      <div className="text-[11px] text-slate-600 font-medium">
                                        판독된 풀이 식: {ev.recognized_work_steps}
                                      </div>
                                    )}
                                  </div>
                                </div>

                                {/* 현장 선생님의 정답·문항 오류 제보 인라인 폼 */}
                                {isReportingThis && reportingQuestion && (
                                  <form
                                    onSubmit={handleSubmitQuestionIssue}
                                    className="bg-rose-50 border border-rose-300 rounded-lg p-3 space-y-2"
                                  >
                                    <div className="text-xs font-bold text-rose-900">
                                      🚩 출판·편집팀에 문항/정답 확인 요청 (ID: {ev.question_id})
                                    </div>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                      <select
                                        value={reportingQuestion.issueType}
                                        onChange={(e) =>
                                          setReportingQuestion({
                                            ...reportingQuestion,
                                            issueType: e.target.value as FieldIssueType,
                                          })
                                        }
                                        className="px-2.5 py-1.5 rounded border border-rose-200 bg-white text-xs font-bold text-slate-700"
                                      >
                                        {(Object.keys(FIELD_ISSUE_TYPE_LABELS) as FieldIssueType[]).map((k) => (
                                          <option key={k} value={k}>
                                            {FIELD_ISSUE_TYPE_LABELS[k]}
                                          </option>
                                        ))}
                                      </select>
                                      <input
                                        type="text"
                                        value={reportingQuestion.suggestedAnswer}
                                        onChange={(e) =>
                                          setReportingQuestion({
                                            ...reportingQuestion,
                                            suggestedAnswer: e.target.value,
                                          })
                                        }
                                        placeholder="선생님이 확인한 올바른 정답 (선택)"
                                        className="px-2.5 py-1.5 rounded border border-rose-200 bg-white text-xs font-medium"
                                      />
                                    </div>
                                    <input
                                      type="text"
                                      required
                                      value={reportingQuestion.reportNote}
                                      onChange={(e) =>
                                        setReportingQuestion({
                                          ...reportingQuestion,
                                          reportNote: e.target.value,
                                        })
                                      }
                                      placeholder="제보 내용 (예: AI 파싱 정답이 24로 되어 있으나 실제 정답은 12cm²임)"
                                      className="w-full px-2.5 py-1.5 rounded border border-rose-200 bg-white text-xs font-medium"
                                    />
                                    <div className="flex justify-end gap-1.5">
                                      <button
                                        type="button"
                                        onClick={() => setReportingQuestion(null)}
                                        className="px-2.5 py-1 bg-white border border-slate-300 rounded text-xs font-bold text-slate-600"
                                      >
                                        취소
                                      </button>
                                      <button
                                        type="submit"
                                        disabled={isSubmittingReport}
                                        className="px-3 py-1 bg-rose-600 text-white rounded text-xs font-bold hover:bg-rose-700 disabled:opacity-50"
                                      >
                                        {isSubmittingReport ? "전송 중..." : "제보 등록"}
                                      </button>
                                    </div>
                                  </form>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
