// src/components/exam/ViewerHeader.tsx
"use client";

import React from "react";
import { useRouter } from "next/navigation";

interface ViewerHeaderProps {
  isExamDistributed: boolean;
  isNewExam: boolean;
  currentExamId: string | null;
  readOnly?: boolean;
  onAttemptLeave: (action: () => void) => void;
}

export default function ViewerHeader({
  isExamDistributed,
  isNewExam,
  currentExamId,
  readOnly = false,
  onAttemptLeave,
}: ViewerHeaderProps) {
  const router = useRouter();

  return (
    <header className="bg-white h-20 px-6 flex justify-between items-center shrink-0 shadow-sm border-b border-slate-200 z-40 no-print">
      <div className="flex items-center gap-6">
        <div
          className="flex items-center gap-3 cursor-pointer hover:opacity-80 transition-opacity"
          onClick={() => onAttemptLeave(() => router.push("/exam-list"))}
        >
          <img
            src="https://kfwlmbwornivkrvoeqdh.supabase.co/storage/v1/object/public/system_images/logica_logo.png"
            className="h-8 object-contain"
            alt="Logica"
          />
          <span className="text-xl font-bold text-slate-800 ml-2 whitespace-nowrap">
            {readOnly ? "시험지 열람" : "시험지 수정 및 배포"}
          </span>
        </div>

        <div className="w-px h-6 bg-slate-300"></div>

        <div className="flex items-center gap-2 whitespace-nowrap">
          {readOnly ? (
            <span className="font-bold bg-slate-100 border border-slate-300 px-3 py-1.5 rounded-lg text-sm text-slate-600">
              🔒 최고관리자 문제지 · 열람 전용
            </span>
          ) : <button
            onClick={() => {
              const params =
                typeof window !== "undefined"
                  ? new URLSearchParams(window.location.search)
                  : null;
              const urlExamId = params?.get("exam_id") || params?.get("id");
              const effectiveExamId = urlExamId || currentExamId;

              if (isExamDistributed && effectiveExamId && !isNewExam) {
                const ok = confirm(
                  "이미 학생에게 출제된 문제지입니다.\n\n문항을 수정해 저장하면 기존 응시 학생들의 채점 기록은 구버전으로 자동 보관되고, 문제지 보관함에는 수정된 최신 문제지 1개만 유지됩니다.\n\n문항 편집 단계로 이동하시겠습니까?"
                );
                if (!ok) return;
              }

              onAttemptLeave(() => {
                if (effectiveExamId && !isNewExam) {
                  [
                    "restoreExamQuestions",
                    "examQuestions",
                    "examUserMergedTextQuestions",
                    "examHiddenImageQuestions",
                    "duplicateExamId",
                    "examEditForceInPlace",
                  ].forEach((k) => sessionStorage.removeItem(k));
                  sessionStorage.setItem("editExamId", effectiveExamId);
                  sessionStorage.setItem("examEditMigratePending", "1");
                  router.push(`/exam/step2?exam_id=${effectiveExamId}`);
                } else {
                  router.push("/exam/step2");
                }
              });
            }}
            className="flex items-center gap-1.5 font-bold bg-slate-50 border border-slate-200 px-3 py-1.5 rounded-lg text-sm shadow-sm transition-colors text-slate-600 hover:text-slate-900 hover:bg-slate-100"
          >
            <svg
              className="w-4 h-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                d="M10 19l-7-7m0 0l7-7m-7 7h18"
              />
            </svg>
            {isExamDistributed && !isNewExam
              ? "이전 단계 (문제 개정 수정)"
              : "이전 단계 (문제 수정)"}
          </button>}
        </div>
      </div>

      <div className="flex items-center gap-4 whitespace-nowrap">
        <div className="flex space-x-6 mr-4 hidden md:flex">
          <div className="flex items-center space-x-2">
            <span className="w-6 h-6 rounded-full bg-slate-100 text-slate-400 text-center text-sm font-bold border border-slate-200">
              1
            </span>
            <span className="font-bold text-slate-400 hidden xl:inline">
              조건 및 단원 설정
            </span>
          </div>
          <div className="flex items-center space-x-2">
            <span className="w-6 h-6 rounded-full bg-slate-100 text-slate-400 text-center text-sm font-bold border border-slate-200">
              2
            </span>
            <span className="font-bold text-slate-400 hidden xl:inline">
              문항 뷰어 &amp; 편집
            </span>
          </div>
          <div className="flex items-center space-x-2">
            <span className="w-6 h-6 rounded-full bg-brand text-white text-center text-sm font-bold shadow-sm">
              3
            </span>
            <span className="font-bold text-brand hidden xl:inline">
              시험지 배포
            </span>
          </div>
        </div>
        <div className="w-px h-6 bg-slate-300 hidden md:block"></div>

        {!isNewExam && (
          <button
            onClick={() =>
              onAttemptLeave(() => {
                if (typeof window !== "undefined" && window.opener) {
                  try {
                    window.close();
                    return;
                  } catch (e) {}
                }
                router.push("/exam-list");
              })
            }
            className="text-slate-500 hover:text-rose-500 font-bold flex items-center gap-2 bg-slate-50 border border-slate-200 hover:bg-rose-50 px-3 py-1.5 rounded-lg text-sm shadow-sm transition-colors"
          >
            닫기 ✖
          </button>
        )}
      </div>
    </header>
  );
}
