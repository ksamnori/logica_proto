// src/app/(dashboard)/question-disputes/page.tsx
"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { formatMathTextForWeb, getCleanUrl } from "@/app/clinic/viewer/utils";
import {
  FIELD_ISSUE_TYPE_LABELS,
  type FieldIssueType,
} from "@/lib/studentProfileDiagnosis";

type DisputeStatusFilter = "OPEN" | "CONFIRMED_FIXED" | "REJECTED" | "ALL";

interface DisputeReportRow {
  report_id: string;
  question_id: string;
  student_id: string | null;
  student_name: string | null;
  tenant_id: string | null;
  tenant_name: string | null;
  issue_type: FieldIssueType;
  current_db_answer: string | null;
  suggested_answer: string | null;
  report_note: string;
  status: "OPEN" | "CONFIRMED_FIXED" | "REJECTED";
  reported_by_name: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  created_at: string;
  question_detail: {
    question_id: string;
    question: string;
    question_2?: string | null;
    image_url?: string | null;
    image_2_url?: string | null;
    answer: string;
    official_answer?: string | null;
    ai_answer?: string | null;
    answer_verification_status?: string | null;
    step_1_concept?: string | null;
    step_2_approach?: string | null;
    step_3_process?: string | null;
    step_4_conclusion?: string | null;
    explanation?: string | null;
    solution?: string | null;
    book_name?: string | null;
    source_book_name?: string | null;
    page_number?: string | number | null;
    final_printed_page?: string | number | null;
    question_number?: string | number | null;
    difficulty?: string | null;
  } | null;
}

export default function QuestionDisputesAdminPage() {
  const router = useRouter();
  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);
  const [statusFilter, setStatusFilter] = useState<DisputeStatusFilter>("OPEN");
  const [keyword, setKeyword] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [migrationApplied, setMigrationApplied] = useState(true);
  const [counts, setCounts] = useState({ OPEN: 0, CONFIRMED_FIXED: 0, REJECTED: 0, ALL: 0 });
  const [reports, setReports] = useState<DisputeReportRow[]>([]);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // 각 제보 카드별 편집 초안 상태
  const [answerDrafts, setAnswerDrafts] = useState<Record<string, string>>({});
  const [editQuestionOpen, setEditQuestionOpen] = useState<Record<string, boolean>>({});
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, string>>({});
  const [showSolutionOpen, setShowSolutionOpen] = useState<Record<string, boolean>>({});
  const [processingId, setProcessingId] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg((prev) => (prev === msg ? null : prev)), 3500);
  };

  useEffect(() => {
    const checkAccess = async () => {
      const role = localStorage.getItem("logica_instructor_role") || "";
      const pos = localStorage.getItem("logica_instructor_position") || "";
      const tId = localStorage.getItem("logica_tenant_id") || "";

      if (!role) {
        router.replace("/home");
        return;
      }

      const isTeacherMode = role === "TEACHER";
      const isSA =
        !isTeacherMode &&
        (role === "SUPER_ADMIN" || pos.includes("최고관리자") || pos.includes("대장"));
      const isPrin =
        !isTeacherMode &&
        (role === "ADMIN" || (pos.includes("원장") && !pos.includes("부원장")));

      if (isSA || isPrin) {
        setIsAuthorized(true);
        return;
      }

      if (role === "TA" || !tId) {
        alert("⛔ 문항 오류 제보 관리 페이지 접근 권한이 없습니다.");
        router.replace("/home");
        return;
      }

      const { data } = await supabase
        .from("tenant_role_permissions")
        .select("allowed_menus")
        .eq("tenant_id", tId)
        .eq("role_name", role)
        .maybeSingle();

      const menus: string[] = Array.isArray(data?.allowed_menus) ? data.allowed_menus : [];
      if (menus.includes("/question-disputes") || menus.includes("action_edit_question")) {
        setIsAuthorized(true);
      } else {
        alert("⛔ 문항 오류 제보 관리 접근 권한이 없습니다. 권한 관리 페이지에서 허용해 주세요.");
        router.replace("/home");
      }
    };
    checkAccess();
  }, [router]);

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

  const fetchReports = useCallback(
    async (status: DisputeStatusFilter) => {
      setIsLoading(true);
      try {
        const headers = await buildAuthHeaders();
        const res = await fetch(`/api/question-disputes?status=${status}`, { headers });
        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data.error || "제보 목록 조회 실패");
        }
        setMigrationApplied(Boolean(data.migrationApplied));
        if (data.counts) setCounts(data.counts);
        const list: DisputeReportRow[] = data.reports || [];
        setReports(list);

        const nextAns: Record<string, string> = {};
        const nextQ: Record<string, string> = {};
        list.forEach((r) => {
          const curAns = r.question_detail?.official_answer || r.question_detail?.answer || r.current_db_answer || "";
          nextAns[r.report_id] = r.suggested_answer || curAns;
          nextQ[r.report_id] = r.question_detail?.question || "";
        });
        setAnswerDrafts(nextAns);
        setQuestionDrafts(nextQ);
      } catch (err: any) {
        alert(err?.message || "제보 목록을 불러오는 중 오류가 발생했습니다.");
      } finally {
        setIsLoading(false);
      }
    },
    [buildAuthHeaders]
  );

  useEffect(() => {
    if (isAuthorized) {
      fetchReports(statusFilter);
    }
  }, [isAuthorized, statusFilter, fetchReports]);

  // MathJax 수식 렌더링 지원
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!document.getElementById("MathJax-script")) {
      (window as any).MathJax = {
        tex: {
          inlineMath: [
            ["$", "$"],
            ["\\(", "\\)"],
          ],
          displayMath: [
            ["$$", "$$"],
            ["\\[", "\\]"],
          ],
          processEscapes: true,
        },
        chtml: { displayAlign: "left" },
      };
      const script = document.createElement("script");
      script.id = "MathJax-script";
      script.src = "https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js";
      script.async = true;
      document.head.appendChild(script);
    }
    const timer = setTimeout(() => {
      (window as any).MathJax?.typesetPromise?.().catch(() => {});
    }, 150);
    return () => clearTimeout(timer);
  }, [reports, showSolutionOpen]);

  const filteredReports = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return reports;
    return reports.filter((r) => {
      const book = r.question_detail?.book_name || r.question_detail?.source_book_name || "";
      const hay = [
        r.question_id,
        book,
        r.report_note,
        r.suggested_answer,
        r.current_db_answer,
        r.reported_by_name,
        r.student_name,
        r.question_detail?.question,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(kw);
    });
  }, [reports, keyword]);

  const handleResolveFix = async (row: DisputeReportRow) => {
    const newAns = String(answerDrafts[row.report_id] ?? "").trim();
    if (!newAns) {
      alert("확정할 정답을 입력해 주세요.");
      return;
    }
    const qEdited = editQuestionOpen[row.report_id]
      ? String(questionDrafts[row.report_id] ?? "").trim()
      : undefined;

    setProcessingId(row.report_id);
    try {
      const headers = await buildAuthHeaders();
      const res = await fetch("/api/question-disputes", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          action: "resolve_fix",
          reportId: row.report_id,
          questionId: row.question_id,
          newAnswer: newAns,
          newQuestionText: qEdited,
          resolutionMemo: `[현장제보 반영] ${row.report_note}`,
          resolveAllForQuestion: true,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "답안 반영 실패");
      }
      showToast("✅ 문제 DB와 교재(숙제) 정답이 모두 수정되고 완료 처리되었습니다.");
      await fetchReports(statusFilter);
    } catch (err: any) {
      alert(err?.message || "처리 중 오류가 발생했습니다.");
    } finally {
      setProcessingId(null);
    }
  };

  const handleStatusChange = async (row: DisputeReportRow, action: "reject" | "reopen") => {
    setProcessingId(row.report_id);
    try {
      const headers = await buildAuthHeaders();
      const res = await fetch("/api/question-disputes", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          action,
          reportId: row.report_id,
          questionId: row.question_id,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "상태 변경 실패");
      }
      showToast(action === "reject" ? "이상 없음(반려)으로 정리되었습니다." : "미처리 상태로 다시 열었습니다.");
      await fetchReports(statusFilter);
    } catch (err: any) {
      alert(err?.message || "상태 변경 중 오류가 발생했습니다.");
    } finally {
      setProcessingId(null);
    }
  };

  if (isAuthorized === null) {
    return <div className="p-10 text-center text-slate-400 font-bold">권한을 확인하는 중입니다...</div>;
  }

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-slate-50 h-full overflow-y-auto custom-scroll p-4 pt-20 sm:p-8 sm:pt-24 font-pretendard">
      {toastMsg && (
        <div className="fixed bottom-6 right-6 z-[9999] bg-slate-900 text-white px-4 py-2.5 rounded-xl shadow-xl text-xs font-bold">
          {toastMsg}
        </div>
      )}

      <div className="max-w-6xl w-full mx-auto space-y-5 pb-20">
        {/* 상단 헤더 */}
        <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-slate-800 tracking-tight flex items-center gap-2">
              <span>🚩</span> 문항·정답 오류 제보 관리
            </h1>
            <p className="text-xs font-bold text-slate-500 mt-1">
              채점 화면 및 학습 진단 검증 중 현장에서 제보된 문항만 모아{" "}
              <strong className="text-slate-700">문제은행(question_db)과 숙제 교재(textbook_question) 정답을 동시 수정</strong>하고 완료 처리합니다.
            </p>
          </div>
          <button
            onClick={() => fetchReports(statusFilter)}
            disabled={isLoading}
            className="px-4 py-2.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold rounded-xl shadow-sm disabled:opacity-50 shrink-0"
          >
            {isLoading ? "불러오는 중..." : "🔄 새로고침"}
          </button>
        </div>

        {!migrationApplied && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-xs font-bold text-amber-800">
            ⚡ 아직 Supabase에 <code className="bg-white px-1.5 py-0.5 rounded border border-amber-300">supabase/stage0_student_profile_diagnosis.sql</code> (20번 마이그레이션)이 실행되지 않아 제보 테이블이 비어 있습니다. SQL 적용 후 현장 제보가 이곳에 수집됩니다.
          </div>
        )}

        {/* 상태 탭 & 검색 바 */}
        <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: "OPEN", label: `🚨 미처리 (${counts.OPEN})` },
                { id: "CONFIRMED_FIXED", label: `✅ 수정 완료 (${counts.CONFIRMED_FIXED})` },
                { id: "REJECTED", label: `✕ 이상 없음·반려 (${counts.REJECTED})` },
                { id: "ALL", label: `전체 (${counts.ALL})` },
              ] as { id: DisputeStatusFilter; label: string }[]
            ).map((tab) => (
              <button
                key={tab.id}
                onClick={() => setStatusFilter(tab.id)}
                className={`px-3.5 py-2 rounded-xl text-xs font-bold border transition-colors ${
                  statusFilter === tab.id
                    ? "bg-slate-900 text-white border-slate-900 shadow-sm"
                    : "bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <input
            type="text"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="교재명 · 문항 ID · 제보자 · 메모 검색"
            className="w-full md:w-72 px-3.5 py-2 rounded-xl border border-slate-300 text-xs font-medium focus:outline-none focus:border-brand bg-white"
          />
        </div>

        {/* 제보 목록 */}
        {isLoading ? (
          <div className="bg-white rounded-2xl border border-slate-200 py-16 text-center text-sm font-bold text-slate-400">
            제보된 문항 목록을 불러오는 중입니다...
          </div>
        ) : filteredReports.length === 0 ? (
          <div className="bg-white rounded-2xl border border-slate-200 py-16 text-center space-y-1">
            <div className="text-3xl">✨</div>
            <p className="text-sm font-bold text-slate-600">해당 조건의 문항 오류 제보가 없습니다.</p>
          </div>
        ) : (
          <div className="space-y-4">
            {filteredReports.map((row) => {
              const q = row.question_detail;
              const bookTitle = q?.book_name || q?.source_book_name || "교재 미상";
              const pageNo = q?.final_printed_page ?? q?.page_number;
              const qNo = q?.question_number;
              const img1 = q?.image_url ? getCleanUrl(q.image_url) : "";
              const img2 = q?.image_2_url ? getCleanUrl(q.image_2_url) : "";
              const curDbAns = q?.official_answer || q?.answer || row.current_db_answer || "";
              const isBusy = processingId === row.report_id;

              const statusBadge =
                row.status === "OPEN"
                  ? "bg-rose-100 text-rose-700 border-rose-200"
                  : row.status === "CONFIRMED_FIXED"
                  ? "bg-emerald-100 text-emerald-700 border-emerald-200"
                  : "bg-slate-100 text-slate-600 border-slate-200";
              const statusText =
                row.status === "OPEN"
                  ? "미처리"
                  : row.status === "CONFIRMED_FIXED"
                  ? "답안 수정 완료"
                  : "이상 없음(반려)";

              return (
                <div
                  key={row.report_id}
                  className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden"
                >
                  {/* 카드 상단 메타 바 */}
                  <div className="bg-slate-50/80 px-5 py-3 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
                      <span className={`px-2.5 py-0.5 rounded-full border ${statusBadge}`}>
                        {statusText}
                      </span>
                      <span className="bg-amber-50 text-amber-800 border border-amber-200 px-2.5 py-0.5 rounded-full">
                        {FIELD_ISSUE_TYPE_LABELS[row.issue_type] || row.issue_type}
                      </span>
                      <span className="text-slate-800">
                        {bookTitle} {pageNo ? `p.${pageNo}` : ""} {qNo ? `${qNo}번` : ""}
                      </span>
                      <code className="text-[11px] font-mono text-slate-400 bg-white border border-slate-200 px-2 py-0.5 rounded">
                        {row.question_id}
                      </code>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-[11px] font-bold text-slate-500">
                      <span>
                        제보: {row.reported_by_name || "선생님"}
                        {row.tenant_name ? ` (${row.tenant_name})` : ""} ·{" "}
                        {new Date(row.created_at).toLocaleString("ko-KR", {
                          month: "numeric",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                      {row.student_id && (
                        <Link
                          href={`/student/${row.student_id}`}
                          className="text-indigo-600 hover:underline bg-indigo-50 border border-indigo-100 px-2 py-0.5 rounded"
                        >
                          학생: {row.student_name || "상세보기"} ↗
                        </Link>
                      )}
                      {row.resolved_by && row.resolved_at && (
                        <span className="text-emerald-700">
                          처리: {row.resolved_by} ({new Date(row.resolved_at).toLocaleDateString("ko-KR")})
                        </span>
                      )}
                    </div>
                  </div>

                  {/* 본문: 제보 사유 + 문항 내용 + 즉시 수정 폼 */}
                  <div className="p-5 grid grid-cols-1 lg:grid-cols-12 gap-5">
                    {/* 좌측 7칸: 문항 원본 미리보기 */}
                    <div className="lg:col-span-7 space-y-3">
                      <div className="bg-rose-50/60 border border-rose-200 rounded-xl p-3.5 space-y-1">
                        <div className="text-xs font-bold text-rose-900">
                          선생님 제보 메모: &ldquo;{row.report_note}&rdquo;
                        </div>
                        <div className="flex flex-wrap gap-4 text-xs font-bold pt-1">
                          <span className="text-slate-600">
                            현재 DB 정답: <strong className="text-slate-900">{curDbAns || "(비어 있음)"}</strong>
                          </span>
                          {row.suggested_answer && (
                            <span className="text-emerald-700">
                              선생님 제안 정답: <strong>{row.suggested_answer}</strong>
                            </span>
                          )}
                        </div>
                      </div>

                      {q ? (
                        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-bold text-slate-500">문항 지문 및 도형</span>
                            <button
                              type="button"
                              onClick={() =>
                                setShowSolutionOpen((prev) => ({
                                  ...prev,
                                  [row.report_id]: !prev[row.report_id],
                                }))
                              }
                              className="text-xs font-bold text-indigo-600 hover:underline"
                            >
                              {showSolutionOpen[row.report_id] ? "해설 접기 ▲" : "기존 해설 보기 ▼"}
                            </button>
                          </div>
                          <div
                            className="math-text text-sm text-slate-800 font-medium leading-relaxed whitespace-pre-wrap bg-white p-3.5 rounded-lg border border-slate-200"
                            dangerouslySetInnerHTML={{ __html: formatMathTextForWeb(q.question) }}
                          />
                          {img1 && (
                            <div className="bg-white p-2.5 rounded-lg border border-slate-200 flex justify-center">
                              <img src={img1} alt="문항 이미지" className="max-h-56 object-contain" />
                            </div>
                          )}
                          {img2 && (
                            <div className="bg-white p-2.5 rounded-lg border border-slate-200 flex justify-center">
                              <img src={img2} alt="문항 보조 이미지" className="max-h-56 object-contain" />
                            </div>
                          )}
                          {q.question_2 && (
                            <div
                              className="math-text text-sm text-slate-800 font-medium leading-relaxed whitespace-pre-wrap bg-white p-3.5 rounded-lg border border-slate-200"
                              dangerouslySetInnerHTML={{ __html: formatMathTextForWeb(q.question_2) }}
                            />
                          )}

                          {showSolutionOpen[row.report_id] && (
                            <div className="bg-white border border-slate-200 rounded-lg p-3.5 space-y-2 text-xs text-slate-600">
                              {q.step_1_concept && (
                                <div>
                                  <strong className="text-indigo-600">[Step 1 개념]</strong>{" "}
                                  <span
                                    dangerouslySetInnerHTML={{
                                      __html: formatMathTextForWeb(q.step_1_concept),
                                    }}
                                  />
                                </div>
                              )}
                              {q.step_2_approach && (
                                <div>
                                  <strong className="text-emerald-600">[Step 2 접근]</strong>{" "}
                                  <span
                                    dangerouslySetInnerHTML={{
                                      __html: formatMathTextForWeb(q.step_2_approach),
                                    }}
                                  />
                                </div>
                              )}
                              {q.step_3_process && (
                                <div>
                                  <strong className="text-amber-600">[Step 3 과정]</strong>{" "}
                                  <span
                                    dangerouslySetInnerHTML={{
                                      __html: formatMathTextForWeb(q.step_3_process),
                                    }}
                                  />
                                </div>
                              )}
                              {q.step_4_conclusion && (
                                <div>
                                  <strong className="text-rose-600">[Step 4 결론]</strong>{" "}
                                  <span
                                    dangerouslySetInnerHTML={{
                                      __html: formatMathTextForWeb(q.step_4_conclusion),
                                    }}
                                  />
                                </div>
                              )}
                              {(q.explanation || q.solution) && (
                                <div>
                                  <strong className="text-slate-700">[해설]</strong>{" "}
                                  <span
                                    dangerouslySetInnerHTML={{
                                      __html: formatMathTextForWeb(q.explanation || q.solution || ""),
                                    }}
                                  />
                                </div>
                              )}
                              {!q.step_1_concept &&
                                !q.step_2_approach &&
                                !q.step_3_process &&
                                !q.step_4_conclusion &&
                                !q.explanation &&
                                !q.solution && (
                                  <div className="text-slate-400 font-bold">등록된 해설이 없습니다.</div>
                                )}
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 text-xs font-bold text-slate-400">
                          해당 문항 ID({row.question_id})가 question_db에서 삭제되었거나 찾을 수 없습니다.
                        </div>
                      )}
                    </div>

                    {/* 우측 5칸: 답안·지문 수정 및 완료 처리 패널 */}
                    <div className="lg:col-span-5 bg-slate-50 border border-slate-200 rounded-xl p-4 flex flex-col justify-between gap-4">
                      <div className="space-y-3">
                        <div className="text-xs font-bold text-slate-800">
                          ✏️ 확정 정답 입력 (question_db + 교재 숙제 동시 반영)
                        </div>
                        <input
                          type="text"
                          value={answerDrafts[row.report_id] ?? ""}
                          onChange={(e) =>
                            setAnswerDrafts((prev) => ({
                              ...prev,
                              [row.report_id]: e.target.value,
                            }))
                          }
                          placeholder="확정할 정답을 입력하세요"
                          className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-sm font-bold text-blue-700 focus:outline-none focus:border-brand"
                        />

                        {q && (
                          <div className="space-y-2">
                            <label className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 cursor-pointer select-none">
                              <input
                                type="checkbox"
                                checked={Boolean(editQuestionOpen[row.report_id])}
                                onChange={(e) =>
                                  setEditQuestionOpen((prev) => ({
                                    ...prev,
                                    [row.report_id]: e.target.checked,
                                  }))
                                }
                                className="w-3.5 h-3.5 rounded accent-brand"
                              />
                              <span>문제 지문 오탈자도 함께 수정하기</span>
                            </label>
                            {editQuestionOpen[row.report_id] && (
                              <textarea
                                rows={4}
                                value={questionDrafts[row.report_id] ?? ""}
                                onChange={(e) =>
                                  setQuestionDrafts((prev) => ({
                                    ...prev,
                                    [row.report_id]: e.target.value,
                                  }))
                                }
                                className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-medium text-slate-800 focus:outline-none focus:border-brand"
                              />
                            )}
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-200">
                        {row.status === "OPEN" ? (
                          <>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleStatusChange(row, "reject")}
                              className="px-3.5 py-2 bg-white hover:bg-slate-100 text-slate-600 border border-slate-300 rounded-xl text-xs font-bold disabled:opacity-50"
                            >
                              ✕ 이상 없음 (반려)
                            </button>
                            <button
                              type="button"
                              disabled={isBusy || !q}
                              onClick={() => handleResolveFix(row)}
                              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold shadow-sm disabled:opacity-50"
                            >
                              {isBusy ? "반영 중..." : "✅ 정답 반영 및 완료 처리"}
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleStatusChange(row, "reopen")}
                              className="px-3.5 py-2 bg-white hover:bg-slate-100 text-slate-600 border border-slate-300 rounded-xl text-xs font-bold disabled:opacity-50"
                            >
                              ↩ 미처리로 되돌리기
                            </button>
                            {q && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => handleResolveFix(row)}
                                className="px-4 py-2 bg-slate-800 hover:bg-slate-900 text-white rounded-xl text-xs font-bold shadow-sm disabled:opacity-50"
                              >
                                {isBusy ? "저장 중..." : "정답 다시 저장"}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
