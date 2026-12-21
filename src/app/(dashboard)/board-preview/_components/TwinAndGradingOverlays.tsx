"use client";

import React from "react";
import {
  type MarkState,
  type PreviewProblem,
  DEMO_STUDENTS,
} from "../_lib/typesAndThemes";
import { renderBoardMathHtml } from "../_lib/boardMathHtml";
import { PreviewMathHtml } from "./PreviewMathHtml";
import { SmartCropImg } from "./SmartCropImg";

export interface TwinAndGradingOverlaysProps {
  projectedTwin: any | null;
  setProjectedTwin: React.Dispatch<React.SetStateAction<any | null>>;
  imgScale: number;
  showAnswers: boolean;
  studentDrawerOpen: boolean;
  setStudentDrawerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  selectedPage: number;
  pageProblems: PreviewProblem[];
  grades: Record<string, MarkState>;
  markAllStudentsO: () => void;
  cycleGradeCell: (stu: string, qid: string) => void;
}

export function TwinAndGradingOverlays({
  projectedTwin,
  setProjectedTwin,
  imgScale,
  showAnswers,
  studentDrawerOpen,
  setStudentDrawerOpen,
  selectedPage,
  pageProblems,
  grades,
  markAllStudentsO,
  cycleGradeCell,
}: TwinAndGradingOverlaysProps) {
  return (
    <>
          {/* 쌍둥이/유사 문제 즉시 호출 오버레이 카드 */}
          {projectedTwin && (
            <div className="absolute inset-x-10 top-16 bottom-16 z-40 rounded-2xl bg-white text-slate-800 shadow-2xl border-2 border-indigo-500 p-6 flex flex-col">
              <div className="flex items-center justify-between pb-3 mb-4 border-b border-slate-200">
                <div className="flex items-center gap-2.5">
                  <span className="px-3 py-1 rounded-full bg-indigo-600 text-white text-xs font-black">
                    {projectedTwin.derivation_type || "추가 문제"}
                  </span>
                  <span className="text-sm font-black text-slate-700">{projectedTwin.source_label || ""}</span>
                  <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-xs font-bold">
                    난이도 {projectedTwin.difficulty || "중"}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setProjectedTwin(null)}
                  className="px-3 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-black text-slate-700"
                >
                  ✕ 닫고 본문으로
                </button>
              </div>
              <div className="flex-1 grid grid-cols-12 gap-6 overflow-y-auto">
                <div className="col-span-8 space-y-4">
                  <PreviewMathHtml
                    className="text-[25px] leading-[1.7] font-bold text-slate-800"
                    html={renderBoardMathHtml(projectedTwin.question, false)}
                  />
                  {projectedTwin.svg && (
                    <div className="w-full flex justify-center">
                      <div
                        className="max-w-lg rounded-xl border p-3 bg-slate-50"
                        dangerouslySetInnerHTML={{ __html: String(projectedTwin.svg) }}
                      />
                    </div>
                  )}
                  {[projectedTwin.image_url, projectedTwin.image_2_url].filter(Boolean).map((u: string) => (
                    <div key={u} className="w-full flex justify-center">
                      <SmartCropImg src={u} scale={imgScale} className="rounded-xl border bg-white p-2.5" />
                    </div>
                  ))}
                  {projectedTwin.question_2 && (
                    <PreviewMathHtml
                      className="text-[23px] leading-[1.65] font-semibold text-slate-800"
                      html={renderBoardMathHtml(projectedTwin.question_2, false)}
                    />
                  )}
                </div>
                <div className="col-span-4 rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50/60 p-4 flex flex-col justify-between">
                  <span className="text-xs font-bold text-slate-400">✍️ 학생 풀이 / 선생님 판서 공간</span>
                  {showAnswers && projectedTwin.answer && (
                    <div className="rounded-xl bg-amber-50 border border-amber-200 p-3">
                      <div className="text-base font-black text-amber-800">
                        정답: <PreviewMathHtml as="span" html={renderBoardMathHtml(projectedTwin.answer, false)} />
                      </div>
                      {projectedTwin.explanation && (
                        <PreviewMathHtml
                          className="mt-1 text-xs text-slate-700"
                          html={renderBoardMathHtml(projectedTwin.explanation, false)}
                        />
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 우측 간단 학생 실시간 채점 드로어 */}
          {studentDrawerOpen && (
            <aside className="absolute right-3 top-14 bottom-14 w-[390px] z-40 rounded-2xl bg-white/95 backdrop-blur-md text-slate-800 shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
              <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                <div>
                  <div className="text-xs font-black text-slate-800">👥 실시간 학생 채점판 ({selectedPage}쪽)</div>
                  <div className="text-[10.5px] text-slate-500">전원 O 처리 후 칸을 누르면 O → △ → X 순환</div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={markAllStudentsO}
                    className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-black"
                  >
                    ✓ 전원 O
                  </button>
                  <button
                    type="button"
                    onClick={() => setStudentDrawerOpen(false)}
                    className="px-2 py-1 text-xs font-bold text-slate-400 hover:text-slate-700"
                  >
                    ✕
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-auto p-2.5">
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-1.5 px-2 text-left font-extrabold sticky left-0 bg-white">학생</th>
                      {pageProblems.map((pr) => (
                        <th key={pr.question_id} className="py-1.5 px-1.5 text-center font-extrabold whitespace-nowrap">
                          {pr.question_number}
                          {pr.sub_num ? `(${pr.sub_num})` : ""}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {DEMO_STUDENTS.map((stu) => (
                      <tr key={stu} className="border-b border-slate-100">
                        <td className="py-2 px-2 font-bold text-slate-700 whitespace-nowrap sticky left-0 bg-white">
                          {stu}
                        </td>
                        {pageProblems.map((pr) => {
                          const val = grades[`${selectedPage}|${stu}|${pr.question_id}`] || "";
                          const cellCls =
                            val === "O"
                              ? "bg-emerald-100 text-emerald-700 border-emerald-300"
                              : val === "△"
                                ? "bg-amber-100 text-amber-700 border-amber-300"
                                : val === "X"
                                  ? "bg-rose-100 text-rose-700 border-rose-300"
                                  : "bg-slate-50 text-slate-300 border-slate-200";
                          return (
                            <td key={pr.question_id} className="p-1 text-center">
                              <button
                                type="button"
                                onClick={() => cycleGradeCell(stu, pr.question_id)}
                                className={`w-8 h-8 rounded-lg border font-black text-sm transition active:scale-95 ${cellCls}`}
                              >
                                {val || "·"}
                              </button>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </aside>
          )}
    </>
  );
}
