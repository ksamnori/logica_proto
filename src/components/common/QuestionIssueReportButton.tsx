// src/components/common/QuestionIssueReportButton.tsx
"use client";

import React, { useState } from "react";
import { supabase } from "@/lib/supabase";
import {
  FIELD_ISSUE_TYPE_LABELS,
  type FieldIssueType,
} from "@/lib/studentProfileDiagnosis";

interface QuestionIssueReportButtonProps {
  questionId: string | number | null | undefined;
  currentAnswer?: string | null;
  studentId?: string | null;
  label?: string;
}

export default function QuestionIssueReportButton({
  questionId,
  currentAnswer,
  studentId,
  label = "🚩 정답·문항 오류 제보",
}: QuestionIssueReportButtonProps) {
  const qid = String(questionId ?? "").trim();
  const [isOpen, setIsOpen] = useState(false);
  const [issueType, setIssueType] = useState<FieldIssueType>("WRONG_ANSWER");
  const [suggestedAnswer, setSuggestedAnswer] = useState("");
  const [reportNote, setReportNote] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [done, setDone] = useState(false);

  if (!qid) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reportNote.trim()) return;
    setIsSubmitting(true);
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      try {
        const { data } = await supabase.auth.getSession();
        if (data.session?.access_token) {
          headers.Authorization = `Bearer ${data.session.access_token}`;
        }
      } catch {}

      const res = await fetch("/api/question-disputes", {
        method: "POST",
        headers,
        body: JSON.stringify({
          questionId: qid,
          studentId: studentId || null,
          issueType,
          currentDbAnswer: currentAnswer ? String(currentAnswer) : null,
          suggestedAnswer: suggestedAnswer.trim() || null,
          reportNote: reportNote.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "문항 오류 제보에 실패했습니다.");
      }
      setDone(true);
      setIsOpen(false);
      setSuggestedAnswer("");
      setReportNote("");
    } catch (err: any) {
      alert(err?.message || "문항 오류 제보 중 문제가 발생했습니다.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="inline-flex flex-col items-end gap-2">
      <div className="flex items-center gap-1.5">
        {done && (
          <span className="text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded">
            ✓ 제보 접수됨
          </span>
        )}
        <button
          type="button"
          onClick={() => setIsOpen((v) => !v)}
          className="text-xs font-bold text-rose-600 hover:text-rose-700 bg-white border border-rose-200 hover:bg-rose-50 px-2.5 py-1 rounded-lg shadow-sm transition-colors"
        >
          {isOpen ? "제보 창 닫기 ✕" : label}
        </button>
      </div>

      {isOpen && (
        <form
          onSubmit={handleSubmit}
          className="w-full min-w-[280px] sm:min-w-[360px] bg-rose-50 border border-rose-300 rounded-xl p-3 space-y-2 text-left shadow-md"
        >
          <div className="text-xs font-bold text-rose-900 flex items-center justify-between gap-2">
            <span>🚩 문항·정답 확인 요청</span>
            <span className="text-[10px] font-mono text-rose-500 truncate max-w-[160px]">
              ID: {qid}
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <select
              value={issueType}
              onChange={(e) => setIssueType(e.target.value as FieldIssueType)}
              className="px-2.5 py-1.5 rounded-lg border border-rose-200 bg-white text-xs font-bold text-slate-700 focus:outline-none focus:border-rose-400"
            >
              {(Object.keys(FIELD_ISSUE_TYPE_LABELS) as FieldIssueType[]).map((k) => (
                <option key={k} value={k}>
                  {FIELD_ISSUE_TYPE_LABELS[k]}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={suggestedAnswer}
              onChange={(e) => setSuggestedAnswer(e.target.value)}
              placeholder="올바른 정답 제안 (선택)"
              className="px-2.5 py-1.5 rounded-lg border border-rose-200 bg-white text-xs font-medium text-slate-800 focus:outline-none focus:border-rose-400"
            />
          </div>
          <input
            type="text"
            required
            value={reportNote}
            onChange={(e) => setReportNote(e.target.value)}
            placeholder="오류 내용 (예: DB 정답이 24로 되어 있으나 실제 정답은 12cm²임)"
            className="w-full px-2.5 py-1.5 rounded-lg border border-rose-200 bg-white text-xs font-medium text-slate-800 focus:outline-none focus:border-rose-400"
          />
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setIsOpen(false)}
              className="px-2.5 py-1 bg-white border border-slate-300 rounded-lg text-xs font-bold text-slate-600 hover:bg-slate-50"
            >
              취소
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-3 py-1 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold disabled:opacity-50"
            >
              {isSubmitting ? "전송 중..." : "출판·관리팀에 제보"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
