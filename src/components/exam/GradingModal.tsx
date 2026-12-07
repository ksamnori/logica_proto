// src/components/exam/GradingModal.tsx
"use client";

import { useEffect, useMemo, useState } from "react";
import { supabase } from "@/lib/supabase";
import { triggerRealtimeQuestionCalibration } from "@/lib/questionRateCalibrationClient";
import { getExamLineageAssignmentsAction } from "@/app/actions/examActions";
import { isAssignmentFinishedStatus } from "@/lib/examLineage";

interface GradingModalProps {
  isOpen: boolean;
  examId: string;
  title: string;
  onClose: () => void;
  onUpdate: () => void;
}

export default function GradingModal({
  isOpen,
  examId,
  title,
  onClose,
  onUpdate,
}: GradingModalProps) {
  const [assignments, setAssignments] = useState<any[]>([]);
  const [termBuckets, setTermBuckets] = useState<
    { key: string; label: string; sortOrder: number; count: number }[]
  >([]);
  const [isLoading, setIsLoading] = useState(false);
  const [examType, setExamType] = useState<string>("시험");
  const [currentVersionNo, setCurrentVersionNo] = useState<number>(1);
  const [hasMultipleVersions, setHasMultipleVersions] = useState<boolean>(false);

  // 🌟 기본 노출: 최근 3개월 학생만 표시 (과거 학생은 기간 드롭다운 또는 이름 검색으로 즉시 접근)
  const [periodFilter, setPeriodFilter] = useState<string>("RECENT_3M");
  const [classFilter, setClassFilter] = useState<string>("ALL");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [includePastUnfinished, setIncludePastUnfinished] = useState<boolean>(false);

  useEffect(() => {
    if (isOpen && examId) {
      setPeriodFilter("RECENT_3M");
      setClassFilter("ALL");
      setSearchQuery("");
      setIncludePastUnfinished(false);
      loadAssignments();
    } else {
      setAssignments([]);
      setTermBuckets([]);
    }
  }, [isOpen, examId]);

  // 채점 화면에서 뒤로가기로 돌아왔을 때(BFCache / 포커스 복귀 포함) 최신 채점 현황 및 점수 자동 갱신
  useEffect(() => {
    if (!isOpen || !examId) return;
    const handleRefresh = () => {
      loadAssignments(true);
      onUpdate();
    };
    window.addEventListener("focus", handleRefresh);
    window.addEventListener("pageshow", handleRefresh);
    return () => {
      window.removeEventListener("focus", handleRefresh);
      window.removeEventListener("pageshow", handleRefresh);
    };
  }, [isOpen, examId]);

  const loadAssignments = async (silent = false) => {
    if (!silent) setIsLoading(true);
    try {
      const tenantId =
        typeof window !== "undefined"
          ? localStorage.getItem("logica_tenant_id") || undefined
          : undefined;

      const res = await getExamLineageAssignmentsAction(examId, tenantId);
      if (!res.success) {
        throw new Error(res.message || "출제 현황 조회 실패");
      }

      if (res.examType) setExamType(res.examType);
      setCurrentVersionNo(res.currentVersionNo || 1);
      setHasMultipleVersions(Boolean(res.hasMultipleVersions));
      setAssignments(res.assignments || []);
      setTermBuckets(res.termBuckets || []);
    } catch (err: any) {
      console.error(err);
      if (!silent) {
        alert("출제 현황을 불러오지 못했습니다.");
      }
    } finally {
      if (!silent) setIsLoading(false);
    }
  };

  const handleCancelAssignment = async (assignmentId: string, targetExamId?: string) => {
    if (
      !confirm(
        "이 학생의 출제를 취소(삭제)하시겠습니까?\n채점 기록이 있다면 모두 삭제됩니다."
      )
    )
      return;
    try {
      await supabase.from("student_answer").delete().eq("exam_assignment_id", assignmentId);
      await supabase.from("admission_test_report").delete().eq("assignment_id", assignmentId);
      await supabase.from("exam_assignment").delete().eq("assignment_id", assignmentId);
      triggerRealtimeQuestionCalibration({ examIds: [targetExamId || examId] });
      alert("출제가 취소되었습니다.");
      loadAssignments();
      onUpdate();
    } catch (err) {
      console.error(err);
      alert("출제 취소 중 오류가 발생했습니다.");
    }
  };

  const openGradingPanel = (a: any) => {
    const assignmentId = a.assignment_id;
    const studentId = a.student_id;
    if (!studentId || studentId === "undefined") {
      alert("학생 정보(ID)를 찾을 수 없습니다. 페이지를 새로고침한 뒤 다시 시도해주세요.");
      return;
    }

    // 채점 페이지에서 뒤로가기/이전화면으로 돌아가기를 눌렀을 때 이 출제 및 채점 현황 모달이 다시 열리도록 저장
    try {
      sessionStorage.setItem(
        "logica_exam_list_grading_modal",
        JSON.stringify({ isOpen: true, examId, title })
      );
      sessionStorage.setItem("logica_exam_list_from_grading_modal", "1");
    } catch (e) {}

    const extraParams = `&from=exam_list&exam_id=${encodeURIComponent(
      examId || ""
    )}&exam_title=${encodeURIComponent(title || "")}`;

    const effectiveType = String(a.examType || examType || "");
    const isAdmissionOrQuarterly =
      effectiveType.includes("입학테스트") ||
      effectiveType.includes("진단평가") ||
      effectiveType.includes("분기테스트") ||
      effectiveType.includes("분기평가");

    if (isAdmissionOrQuarterly) {
      window.location.href = `/admission/review?assignment_id=${assignmentId}&student_id=${studentId}${extraParams}`;
    } else {
      window.location.href = `/homework/review?assignment_id=${assignmentId}&student_id=${studentId}&is_exam_hw=true${extraParams}`;
    }
  };

  const getStudentName = (a: any): string => {
    const stu = Array.isArray(a.student) ? a.student[0] : a.student;
    return stu?.name || "이름 없음";
  };

  const getStudentStatus = (a: any): string => {
    const stu = Array.isArray(a.student) ? a.student[0] : a.student;
    return stu?.status || "재원";
  };

  const getClassName = (a: any): string => {
    const cls = Array.isArray(a.class) ? a.class[0] : a.class;
    return cls?.name || "반 미지정";
  };

  const recent3MCount = useMemo(
    () => assignments.filter((a) => a.isRecent3M).length,
    [assignments]
  );

  const hiddenPastAssignments = useMemo(
    () => assignments.filter((a) => !a.isRecent3M),
    [assignments]
  );

  const hiddenPastUnfinishedCount = useMemo(
    () =>
      hiddenPastAssignments.filter(
        (a) =>
          !isAssignmentFinishedStatus(a.status) &&
          getStudentStatus(a) !== "퇴원"
      ).length,
    [hiddenPastAssignments]
  );

  const periodScopedAssignments = useMemo(() => {
    const q = searchQuery.trim().normalize("NFC").toLowerCase();
    // 🌟 검색어 입력 시 기간 필터와 무관하게 전체 누적(구버전 포함) 학생에서 즉시 검색
    if (q) {
      return assignments.filter((a) => {
        const sName = getStudentName(a).normalize("NFC").toLowerCase();
        const cName = getClassName(a).normalize("NFC").toLowerCase();
        return sName.includes(q) || cName.includes(q);
      });
    }

    if (periodFilter === "RECENT_3M") {
      return assignments.filter((a) => {
        if (a.isRecent3M) return true;
        if (
          includePastUnfinished &&
          !isAssignmentFinishedStatus(a.status) &&
          getStudentStatus(a) !== "퇴원"
        ) {
          return true;
        }
        return false;
      });
    }

    if (periodFilter === "ALL") {
      return assignments;
    }

    return assignments.filter((a) => a.termKey === periodFilter);
  }, [assignments, periodFilter, searchQuery, includePastUnfinished]);

  const classOptions = useMemo(() => {
    const map = new Map<string, number>();
    periodScopedAssignments.forEach((a) => {
      const cName = getClassName(a);
      map.set(cName, (map.get(cName) || 0) + 1);
    });
    return Array.from(map.entries()).sort((a, b) => a[0].localeCompare(b[0], "ko"));
  }, [periodScopedAssignments]);

  const visibleAssignments = useMemo(() => {
    if (classFilter === "ALL") return periodScopedAssignments;
    return periodScopedAssignments.filter((a) => getClassName(a) === classFilter);
  }, [periodScopedAssignments, classFilter]);

  if (!isOpen) return null;

  const isSearchActive = searchQuery.trim().length > 0;

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex justify-center items-center p-4 animate-[fadeIn_0.2s_ease-out]">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl max-h-[88vh] flex flex-col overflow-hidden">
        <div className="bg-emerald-600 px-6 py-4 flex justify-between items-center shrink-0">
          <h2 className="text-white font-bold text-lg flex items-center gap-2">
            <span className="text-xl">✅</span> 출제 및 채점 현황
            {hasMultipleVersions && (
              <span className="text-xs font-extrabold bg-white/20 text-white px-2 py-0.5 rounded-full">
                현재 v{currentVersionNo} · 구버전 기록 통합
              </span>
            )}
          </h2>
          <button
            onClick={onClose}
            className="text-emerald-100 hover:text-white transition-colors"
          >
            <svg
              className="w-6 h-6"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>

        <div className="px-6 py-4 bg-emerald-50/50 border-b border-slate-200 shrink-0 space-y-3">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div>
              <p className="text-sm font-bold text-brand mb-0.5">
                [{examType}] {title}
              </p>
              <p className="text-xs font-bold text-slate-500">
                기본으로 최근 3개월 배부 학생만 표시됩니다. 이전 학기·구버전 학생은 기간을 변경하거나 이름을 검색해 바로 채점할 수 있습니다.
              </p>
            </div>
          </div>

          {/* 🌟 3단 필터 바: 기간(학기) 드롭다운 + 반 필터 + 전체 기간 통합 이름 검색 */}
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={periodFilter}
              onChange={(e) => {
                setPeriodFilter(e.target.value);
                setClassFilter("ALL");
              }}
              disabled={isSearchActive}
              className={`border border-slate-300 rounded-lg px-3 py-1.5 text-xs font-bold bg-white text-slate-700 focus:outline-none focus:border-emerald-600 shadow-sm ${
                isSearchActive ? "opacity-50 cursor-not-allowed" : ""
              }`}
            >
              <option value="RECENT_3M">
                최근 3개월 (기본 · {recent3MCount}명)
              </option>
              {termBuckets.length > 0 && (
                <optgroup label="3개월 학기별 조회">
                  {termBuckets.map((tb) => (
                    <option key={tb.key} value={tb.key}>
                      {tb.label} ({tb.count}명)
                    </option>
                  ))}
                </optgroup>
              )}
              <option value="ALL">
                전체 누적 보기 ({assignments.length}명
                {hasMultipleVersions ? " · 구버전 포함" : ""})
              </option>
            </select>

            <select
              value={classFilter}
              onChange={(e) => setClassFilter(e.target.value)}
              className="border border-slate-300 rounded-lg px-3 py-1.5 text-xs font-bold bg-white text-slate-700 focus:outline-none focus:border-emerald-600 shadow-sm max-w-[180px]"
            >
              <option value="ALL">
                전체 반 ({periodScopedAssignments.length}명)
              </option>
              {classOptions.map(([cName, cnt]) => (
                <option key={cName} value={cName}>
                  {cName} ({cnt}명)
                </option>
              ))}
            </select>

            <div className="relative flex-1 min-w-[180px]">
              <span className="absolute inset-y-0 left-0 flex items-center pl-2.5 text-slate-400 text-xs pointer-events-none">
                🔍
              </span>
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="학생 이름 검색 (3개월 이전·구버전 자동 포함)"
                className="w-full pl-8 pr-7 py-1.5 border border-slate-300 rounded-lg text-xs font-bold text-slate-700 bg-white placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 shadow-sm"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute inset-y-0 right-0 flex items-center pr-2.5 text-slate-400 hover:text-rose-500 text-xs font-bold"
                >
                  ✕
                </button>
              )}
            </div>
          </div>

          {isSearchActive && (
            <div className="flex items-center justify-between bg-indigo-50 border border-indigo-200 text-indigo-700 px-3 py-1.5 rounded-lg text-xs font-bold">
              <span>
                🔍 전체 누적 기록{hasMultipleVersions ? "(구버전 포함)" : ""}에서{" "}
                <strong className="underline">{searchQuery.trim()}</strong> 검색 결과{" "}
                {visibleAssignments.length}건
              </span>
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="text-indigo-600 hover:text-indigo-900 underline"
              >
                검색 초기화
              </button>
            </div>
          )}

          {!isSearchActive &&
            periodFilter === "RECENT_3M" &&
            hiddenPastUnfinishedCount > 0 && (
              <div className="flex items-center justify-between bg-amber-50 border border-amber-200 text-amber-800 px-3 py-1.5 rounded-lg text-xs font-bold">
                <span>
                  ⚠️ 3개월 이전 배부 건 중 미완료 재원생{" "}
                  <strong>{hiddenPastUnfinishedCount}명</strong>이 있습니다.
                </span>
                <button
                  type="button"
                  onClick={() => setIncludePastUnfinished((prev) => !prev)}
                  className={`px-2.5 py-0.5 rounded border text-[11px] font-extrabold transition-colors ${
                    includePastUnfinished
                      ? "bg-amber-600 text-white border-amber-600"
                      : "bg-white text-amber-700 border-amber-300 hover:bg-amber-100"
                  }`}
                >
                  {includePastUnfinished
                    ? "과거 미완료 숨기기"
                    : "과거 미완료 함께 보기"}
                </button>
              </div>
            )}
        </div>

        <div className="flex-1 overflow-y-auto p-6 bg-slate-50 custom-scroll">
          {isLoading ? (
            <div className="text-center py-10 text-slate-400 font-bold text-sm">
              목록을 불러오는 중입니다...
            </div>
          ) : assignments.length === 0 ? (
            <div className="text-center py-10 text-slate-400 font-bold text-sm bg-white rounded-xl border border-slate-200">
              아직 출제된 학생이 없습니다.
            </div>
          ) : visibleAssignments.length === 0 ? (
            <div className="text-center py-10 bg-white rounded-xl border border-slate-200 space-y-3">
              <p className="text-slate-500 font-bold text-sm">
                {isSearchActive
                  ? "검색 조건에 일치하는 학생이 없습니다."
                  : periodFilter === "RECENT_3M"
                  ? `최근 3개월 이내에 배부된 학생이 없습니다. (이전 기간 누적 ${hiddenPastAssignments.length}명 보관 중)`
                  : "선택한 기간/반 조건에 해당하는 학생이 없습니다."}
              </p>
              {!isSearchActive &&
                periodFilter === "RECENT_3M" &&
                hiddenPastAssignments.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setPeriodFilter("ALL")}
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold shadow-sm transition-colors"
                  >
                    📅 이전 기간 누적 학생 전체 보기 ({assignments.length}명)
                  </button>
                )}
            </div>
          ) : (
            <div className="space-y-3">
              {visibleAssignments.map((a) => {
                const sName = getStudentName(a);
                const sStatus = getStudentStatus(a);
                const cName = getClassName(a);
                const isCompleted = isAssignmentFinishedStatus(a.status);
                const isOldVersion =
                  hasMultipleVersions &&
                  (a.isArchivedVersion || a.versionNo !== currentVersionNo);
                const effectiveRowType = String(a.examType || examType || "");

                return (
                  <div
                    key={a.assignment_id}
                    className="bg-white border border-slate-200 rounded-xl p-4 flex items-center justify-between shadow-sm hover:border-emerald-300 transition-colors"
                  >
                    <div className="min-w-0 pr-2">
                      <div className="flex items-center gap-1.5 mb-1.5 flex-wrap">
                        <span className="bg-brand text-white text-xs font-bold px-2 py-0.5 rounded shadow-sm">
                          {cName}
                        </span>
                        <span className="text-[14px] font-bold text-slate-800">
                          {sName}
                        </span>
                        {sStatus && sStatus !== "재원" && (
                          <span className="text-[11px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 border border-slate-200">
                            {sStatus}
                          </span>
                        )}
                        {hasMultipleVersions && (
                          <span
                            className={`text-[11px] font-bold px-1.5 py-0.5 rounded border ${
                              isOldVersion
                                ? "bg-amber-50 text-amber-700 border-amber-200"
                                : "bg-indigo-50 text-indigo-600 border-indigo-200"
                            }`}
                            title={
                              isOldVersion
                                ? "문항 개정 전 구버전 문제지로 응시한 기록입니다 (클릭 시 당시 문제지 기준으로 채점창이 열립니다)"
                                : "현재 최신 버전 문제지 응시 기록"
                            }
                          >
                            {isOldVersion
                              ? `v${a.versionNo} 구버전`
                              : `v${a.versionNo}`}
                          </span>
                        )}
                        {!a.isRecent3M && (
                          <span className="text-[11px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 border border-slate-200">
                            {a.termLabel}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          className={`text-xs font-bold px-1.5 py-0.5 rounded border ${
                            isCompleted
                              ? "bg-emerald-50 text-emerald-600 border-emerald-200"
                              : "bg-rose-50 text-rose-500 border-rose-200"
                          }`}
                        >
                          {a.status || "미응시"}
                        </span>
                        {isCompleted && (
                          <span className="text-xs font-bold text-brand">
                            {a.total_score}점
                          </span>
                        )}
                        <span className="text-xs text-slate-400 font-bold">
                          {new Date(a.created_at).toLocaleDateString()} 배부
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0 pl-4 border-l border-slate-100">
                      {isCompleted &&
                        (effectiveRowType.includes("중간평가") ||
                          effectiveRowType.includes("중간테스트") ||
                          effectiveRowType.includes("분기평가") ||
                          effectiveRowType.includes("분기테스트")) && (
                          <button
                            type="button"
                            onClick={() =>
                              window.open(
                                `/print/eval-report?assignment_id=${a.assignment_id}`,
                                "_blank"
                              )
                            }
                            className="px-3 py-2 bg-[#1e493b] text-white hover:bg-[#122e25] rounded-lg text-xs font-bold transition-colors shadow-sm"
                            title="A4 1페이지 평가 분석 리포트 열기"
                          >
                            📊 리포트
                          </button>
                        )}
                      <button
                        onClick={() => openGradingPanel(a)}
                        className="px-4 py-2 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200 rounded-lg text-xs font-bold transition-colors shadow-sm"
                      >
                        {isCompleted ? "결과 리뷰" : "수동 채점"}
                      </button>
                      <button
                        onClick={() =>
                          handleCancelAssignment(a.assignment_id, a.exam_id)
                        }
                        className="px-3 py-2 bg-white text-rose-500 hover:bg-rose-50 border border-slate-200 hover:border-rose-200 rounded-lg text-xs font-bold transition-colors shadow-sm"
                      >
                        출제 취소
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
