// src/app/(dashboard)/clinic-pad-preview/_components/PadStudentPortal.tsx
"use client";

import React, { useLayoutEffect, useRef, useState } from "react";
import {
  isWeeklyIncorrectExam,
  type PadBoxKey,
  type PadPortalContext,
} from "@/components/clinic/ClinicPreviewSimulator";
import type {
  PadPortalData,
  PadPortalItem,
  PadStudent,
} from "@/lib/clinic-pad-preview/padPreviewData";

/** 이번 미리보기에서 학생이 진행한 결과 (과제 key별) */
export type PadTaskOverlay = Record<
  string,
  { status: string; score: number | null; remain: number }
>;

interface PadStudentPortalProps {
  ctx: PadPortalContext;
  student: PadStudent;
  data: PadPortalData;
  overlay: PadTaskOverlay;
  selectedClass: string;
  onSelectClass: (className: string) => void;
  selectedTaskIdx: Record<string, number>;
  onSelectTask: (cardKey: string, idx: number) => void;
  isLoadingTask: boolean;
  onStart: (box: PadBoxKey, item: PadPortalItem | null) => void;
}

/** 학생 태블릿 기준 크기. 이보다 좁은 자리(메뉴·관제탑이 함께 보일 때)에서는 비율대로 줄여 같은 배치를 유지 */
const PAD_WIDTH = 1400;
const PAD_HEIGHT = 900;

/** 이 요소에는 캔버스가 없으므로 zoom으로 줄여도 필기 좌표에 영향이 없음 (풀이 화면에는 쓰지 말 것) */
function PadScaleFrame({ children }: { children: React.ReactNode }) {
  const outerRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  useLayoutEffect(() => {
    const el = outerRef.current;
    if (!el) return;
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const zoom = box ? Math.min(1, box.w / PAD_WIDTH, box.h / PAD_HEIGHT) || 1 : 1;
  return (
    <div ref={outerRef} className="flex-1 min-h-0 relative overflow-hidden bg-slate-50">
      {box && (
        <div
          className="absolute top-0 left-0 flex flex-col"
          style={{ width: box.w / zoom, height: box.h / zoom, zoom }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

const FINAL_STATUSES = ["최종완료", "완료", "채점완료"];

/** DB에서 읽은 과제 목록에 이번 미리보기의 진행 결과를 겹쳐 포털 카드용 값으로 정리 */
function buildClassProgress(data: PadPortalData, overlay: PadTaskOverlay, className: string) {
  const raw = data.byClass[className];
  const apply = (list: PadPortalItem[] | undefined, keepWhenSolved = false) =>
    (list || [])
      .map((it) => (overlay[it.key] ? { ...it, ...overlay[it.key] } : it))
      .filter(
        (it) =>
          !FINAL_STATUSES.includes(it.status) &&
          (keepWhenSolved || it.remain > 0 || !overlay[it.key])
      );

  const regular = apply(raw?.regularExams, true);
  const similar = apply(raw?.similarExams);
  const examList = regular.length > 0 ? regular : similar;
  const hwList = apply(raw?.hwList);
  const overdueList = apply(raw?.overdueList);
  const printQCount = overlay.print ? overlay.print.remain : data.incorrectQids.length;
  const sum = (list: PadPortalItem[]) => list.reduce((acc, it) => acc + it.remain, 0);
  const clearedNow = [...(raw?.regularExams || []), ...(raw?.similarExams || [])].some(
    (it) => overlay[it.key] && !["미응시", "진행중", "대기"].includes(overlay[it.key].status)
  );

  return {
    activeExamMode: regular.length > 0 ? "TEST" : similar.length > 0 ? "SIMILAR" : "DONE",
    hasAnyExamClearedToday: Boolean(raw?.hasAnyExamCleared) || clearedNow,
    examList,
    hwList,
    overdueList,
    examQCount: sum(examList),
    hwQCount: sum(hwList),
    overdueQCount: sum(overdueList),
    printQCount,
    printPendingCount: printQCount > 0 ? 1 : 0,
    printTitles: printQCount > 0 ? ["[통합] 누적 오답 클리닉"] : [],
    examType: examList[0]?.exType || "",
  };
}

/**
 * 학생 포털(/student/portal)과 같은 화면 구성의 미리보기용 포털.
 * 카드·상단 막대의 모양과 잠금 규칙은 학생 포털을 그대로 따르며, DB에는 아무것도 기록하지 않습니다.
 */
export default function PadStudentPortal({
  ctx,
  student,
  data,
  overlay,
  selectedClass,
  onSelectClass,
  selectedTaskIdx,
  onSelectTask,
  isLoadingTask,
  onStart,
}: PadStudentPortalProps) {
    const progress = buildClassProgress(data, overlay, selectedClass);
    const doneOr = (hasWork: boolean) => (hasWork ? '미응시' : '최종완료');
    const blockState: Record<PadBoxKey, string> = {
        exam: doneOr(progress.examList.length > 0),
        hw: doneOr(progress.hwList.length > 0),
        print: doneOr(progress.printQCount > 0),
        overdue: doneOr(progress.overdueList.length > 0),
    };

    const countPending = (className: string) => {
        const p = buildClassProgress(data, overlay, className);
        const first = p.examList[0];
        const isFirstFixed = first?.status === '채점확정' && (first.score === 100 || p.examQCount <= 0);
        return p.examList.length + p.hwList.length + p.overdueList.length + p.printPendingCount - (isFirstFixed ? 1 : 0);
    };

    const remainingMs = ctx.clinicRemainingMs;
    const isUrgent = remainingMs <= 5 * 60 * 1000;
    const totalSec = Math.max(0, Math.floor(remainingMs / 1000));
    const timeStr = `${Math.floor(totalSec / 3600)}:${String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0')}:${String(totalSec % 60).padStart(2, '0')}`;

    const renderCard = (typeKey: Exclude<PadBoxKey, 'overdue'>, className: string) => {
        const cState = blockState;
        const prog = progress;
        const items: PadPortalItem[] = typeKey === 'exam' ? prog.examList : typeKey === 'hw' ? prog.hwList : [];
        const cardKey = `${className}-${typeKey}`;
        
        const selectedIdx = selectedTaskIdx[cardKey] || 0;
        const selectedItem: any = items[selectedIdx] || items[0] || {};
        const hasMultiple = items.length > 1;

        const isBoxDone = (typeKey === 'print' ? (prog.printPendingCount === 0) : (items.length === 0)) || cState[typeKey] === '최종완료' || cState[typeKey] === '채점완료';
        
        const isExamClearedToProceed = cState.exam === '최종완료' 
            || prog.hasAnyExamClearedToday 
            || (prog.examList?.length || 0) === 0;
        const isLocked = typeKey !== 'exam' && !isBoxDone && !isExamClearedToProceed; 

        const qCount = typeKey === 'exam' ? prog.examQCount : typeKey === 'hw' ? prog.hwQCount : typeKey === 'print' ? prog.printQCount : 0;
        const pendingStacks = typeKey === 'print' ? prog.printPendingCount : items.length;
        const titleArray = typeKey === 'print' ? (prog.printTitles || []) : items.map((it:any) => it.title);

        const examStatus = typeKey === 'exam' ? (selectedItem.status || '대기') : '대기';
        const initialScore = typeKey === 'exam' ? selectedItem.score : null;

        const isSelectedItemWaiting = typeKey === 'exam' && examStatus === '제출완료'; 
        const isSelectedItemFixing = typeKey === 'exam' && examStatus === '채점확정'; 
        const isSelectedItem100 = isSelectedItemFixing && (initialScore === 100 || (selectedItem.remain !== undefined && selectedItem.remain <= 0));

        const exType = selectedItem.exType || prog.examType || '';

        let theme: any;
        if (typeKey === 'exam') {
            if (prog.activeExamMode === 'SIMILAR') {
                const isSelectedWeeklyPrint = isWeeklyIncorrectExam(exType, selectedItem.title) || ['오답프린트', '오답'].includes(exType);
                const simLabel = isSelectedWeeklyPrint
                    ? '🖨️ 주간 오답'
                    : (exType === '오답유사' ? '🔁 오답유사' : '🔁 과제오답유사');
                const simDesc = isSelectedWeeklyPrint
                    ? '이번 주 틀렸던 오답 문제를 다시 풀어봅니다.'
                    : '과제에서 틀렸던 문제와 비슷한 문제를 다시 풀어봅니다.';
                theme = { label: simLabel, desc: simDesc, bg: 'bg-gradient-to-br from-violet-200 to-violet-50', badge: 'bg-white/60 text-violet-800 border border-violet-200', btnBg: 'bg-white hover:bg-violet-50', btnText: 'text-violet-700', textColor: 'text-violet-900/80', accent: 'text-violet-800' };
            } else {
                if (['분기테스트', '분기평가'].includes(exType)) {
                    theme = { label: '📅 분기평가', desc: '해당 분기의 학업 성취도를 종합적으로 평가합니다.', bg: 'bg-gradient-to-br from-fuchsia-200 to-fuchsia-50', badge: 'bg-white/60 text-fuchsia-800 border border-fuchsia-200', btnBg: 'bg-white hover:bg-fuchsia-50', btnText: 'text-fuchsia-700', textColor: 'text-fuchsia-900/80', accent: 'text-fuchsia-800' };
                } else if (['중간테스트', '중간평가'].includes(exType)) {
                    theme = { label: '📝 중간평가', desc: '이번 중간평가를 응시합니다.', bg: 'bg-gradient-to-br from-indigo-200 to-indigo-50', badge: 'bg-white/60 text-indigo-800 border border-indigo-200', btnBg: 'bg-white hover:bg-indigo-50', btnText: 'text-indigo-700', textColor: 'text-indigo-900/80', accent: 'text-indigo-800' };
                } else if (['입학테스트', '진단평가'].includes(exType)) {
                    theme = { label: '📊 진단평가', desc: '현재 실력을 진단하기 위한 평가를 진행합니다.', bg: 'bg-gradient-to-br from-cyan-200 to-cyan-50', badge: 'bg-white/60 text-cyan-800 border border-cyan-200', btnBg: 'bg-white hover:bg-cyan-50', btnText: 'text-cyan-700', textColor: 'text-cyan-900/80', accent: 'text-cyan-800' };
                } else {
                    const finalLabel = exType === '주간테스트' || !exType ? '📝 주간테스트' : `📝 ${exType}`;
                    theme = { label: finalLabel, desc: '오늘 배정된 테스트를 응시합니다.', bg: 'bg-gradient-to-br from-blue-200 to-blue-50', badge: 'bg-white/60 text-blue-800 border border-blue-200', btnBg: 'bg-white hover:bg-blue-50', btnText: 'text-blue-700', textColor: 'text-slate-600', accent: 'text-blue-800' };
                }
            }

            if (isSelectedItemWaiting) {
                theme.label = '⏳ 채점 대기 중';
                theme.desc = '제출이 완료되었습니다! 선생님이 확인 후 최종 확정해 주실 때까지 잠시 기다려주세요.';
                theme.bg = 'bg-gradient-to-br from-slate-200 to-slate-50';
                theme.badge = 'bg-slate-300/50 text-slate-800';
                theme.btnBg = 'bg-white/50';
                theme.btnText = 'text-slate-600';
                theme.textColor = 'text-slate-600';
                theme.accent = 'text-slate-700';
            } else if (isSelectedItemFixing) {
                theme.label = '✍️ 시험지 오답 고치기';
                theme.desc = '채점이 확정되었습니다. 돌려받은 기존 시험지를 보면서 틀린 문제를 다시 풀고 정답을 입력하세요!';
                theme.bg = 'bg-gradient-to-br from-amber-200 to-yellow-50';
                theme.badge = 'bg-white/60 text-amber-900 border border-amber-300';
                theme.btnBg = 'bg-amber-400 hover:bg-amber-300'; 
                theme.btnText = 'text-amber-950';
                theme.textColor = 'text-slate-700';
                theme.accent = 'text-amber-800';
            }
        }
        else if (typeKey === 'hw') theme = { label: '📚 과제', desc: '미제출 과제 문항을 학습합니다.', bg: 'bg-gradient-to-br from-orange-200 to-orange-50', badge: 'bg-white/60 text-orange-900 border border-orange-200', btnBg: 'bg-white hover:bg-orange-50', btnText: 'text-orange-700', textColor: 'text-slate-600', accent: 'text-orange-800' };
        else theme = { label: '🖨️ 오답', desc: '틀린 문제들만 모아 다시 풉니다.', bg: 'bg-gradient-to-br from-emerald-200 to-emerald-50', badge: 'bg-white/60 text-emerald-900 border border-emerald-200', btnBg: 'bg-white hover:bg-emerald-50', btnText: 'text-emerald-700', textColor: 'text-slate-600', accent: 'text-emerald-800' };

        const badgeLabel = typeKey === 'print' ? '통합' : typeKey === 'exam' ? `남은 평가 ${pendingStacks}건` : `남은 과제 ${pendingStacks}건`;

        return (
            <div key={cardKey} className={`w-full h-full ${theme.bg} rounded-[2rem] p-8 md:p-10 shadow-xl relative overflow-hidden group flex flex-col transition-all duration-300 ${isLocked ? 'grayscale opacity-60 bg-slate-200' : ''}`}>
                {isLocked && <div className="absolute inset-0 bg-white/40 z-0"></div>}
                {isBoxDone && <span className={`absolute top-6 right-6 bg-white/90 text-slate-800 text-sm md:text-base font-bold px-4 py-2 rounded-full shadow-md z-20 border border-slate-100`}>✅ 모두 완료됨</span>}
                
                <div className="relative z-10 shrink-0">
                    <div className="flex flex-wrap items-center gap-2.5 mb-3 pr-[120px] md:pr-[220px]">
                        <span className={`text-sm md:text-base font-bold ${isLocked ? 'bg-white/60 text-slate-500 shadow-sm' : theme.badge} px-4 py-2 rounded-xl shadow-sm flex items-center`}>
                            {isLocked ? '🔒 잠김' : theme.label}
                        </span>
                        {pendingStacks > 1 && !isBoxDone && !isLocked && !isSelectedItemWaiting && (
                            <span className="text-sm font-bold bg-white/60 text-slate-700 px-3 py-1.5 rounded-lg shadow-sm border border-white">
                                {badgeLabel}
                            </span>
                        )}
                    </div>
                    
                    <div className="absolute top-0 right-0 flex flex-col items-end gap-2 z-20 w-auto max-w-[55%] md:max-w-[300px]">
                        <div className="flex items-center gap-2">
                            {isSelectedItemWaiting && initialScore !== null && (
                                <span className="text-sm md:text-base font-bold text-slate-700 bg-white/60 px-3.5 py-1.5 rounded-lg whitespace-nowrap shadow-sm border border-white/50">가채점: {initialScore}점</span>
                            )}
                            {!isBoxDone && !isSelectedItemWaiting && qCount > 0 && <span className={`text-sm md:text-base font-bold ${isLocked ? 'text-slate-500 bg-white/50' : 'text-slate-700 bg-white/60'} px-3.5 py-1.5 rounded-lg whitespace-nowrap shadow-sm border border-white/50`}>남은 문제: {selectedItem.remain || qCount}</span>}
                        </div>
                        {hasMultiple && !isBoxDone && !isLocked && !isSelectedItemWaiting && (
                            <select
                                value={selectedIdx}
                                onChange={(e) => onSelectTask(cardKey, Number(e.target.value))}
                                className="max-w-full w-[240px] text-xs md:text-sm font-bold bg-white/60 text-slate-800 border border-white/50 rounded-xl px-3 py-2 outline-none cursor-pointer truncate appearance-none hover:bg-white/80 transition-colors shadow-sm"
                                style={{ backgroundImage: `url("data:image/svg+xml;charset=US-ASCII,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22292.4%22%20height%3D%22292.4%22%3E%3Cpath%20fill%3D%22%23475569%22%20d%3D%22M287%2069.4a17.6%2017.6%200%200%200-13-5.4H18.4c-5%200-9.3%201.8-12.9%205.4A17.6%2017.6%200%200%200%200%2082.2c0%205%201.8%209.3%205.4%2012.9l128%20127.9c3.6%203.6%207.8%205.4%2012.8%205.4s9.2-1.8%2012.8-5.4L287%2095c3.5-3.5%205.4-7.8%205.4-12.8%200-5-1.9-9.2-5.5-12.8z%22%2F%3E%3C%2Fsvg%3E")`, backgroundRepeat: 'no-repeat', backgroundPosition: 'right 12px top 50%', backgroundSize: '10px auto' }}
                            >
                                {items.map((item: any, idx: number) => (
                                    <option key={idx} value={idx} className="text-slate-800 bg-white">
                                        {item.title} (남은 {item.remain}문제)
                                    </option>
                                ))}
                            </select>
                        )}
                    </div>
                    
                    <h3 className={`text-[26px] md:text-[32px] lg:text-[36px] font-bold mb-1.5 leading-tight ${isLocked ? 'text-slate-400' : 'text-slate-800'} pr-[80px] md:pr-[120px]`}>
                        {isSelectedItemWaiting || isSelectedItemFixing ? '' : theme.label.replace(/[^가-힣 ]/g, '').trim() + ' 클리닉'}
                        {isSelectedItemWaiting ? '채점 결과 확인 중' : ''}
                        {isSelectedItemFixing && !isSelectedItem100 ? '시험지 오답 고치기' : ''}
                        {isSelectedItem100 ? (initialScore === 100 ? '모든 문제를 맞췄습니다!' : '모든 오답 정정을 마쳤습니다!') : ''}
                    </h3>
                    
                    <p className={`text-sm md:text-base font-medium mt-0 mb-1.5 leading-snug ${isLocked ? 'text-slate-400' : theme.textColor} pr-[60px] md:pr-[10px]`}>
                        {isLocked ? '첫 번째 학습을 먼저 제출해주세요.' : (isSelectedItem100 ? '선택하신 학습에 더 이상 정정할 오답이 없습니다!' : theme.desc)}
                    </p>
                </div>

                <div className="relative z-10 flex flex-1 min-h-0 items-stretch justify-between gap-4 mt-2">
                    <div className="flex-1 min-h-0 overflow-y-auto no-scrollbar flex flex-col justify-start pb-1">
                        {!isBoxDone && titleArray.length > 0 && (
                            <div className="flex flex-col gap-2">
                                {titleArray.slice(0, 4).map((t: string, idx: number) => (
                                    <div key={idx} className={`text-lg md:text-xl font-bold ${isLocked ? 'text-slate-400' : theme.accent} truncate flex items-center gap-3`} title={t}>
                                        <span className="w-2 h-2 rounded-full bg-current opacity-70 shrink-0"></span> <span className="truncate text-slate-700">{t}</span>
                                    </div>
                                ))}
                                {titleArray.length > 4 && (
                                    <div className={`text-sm md:text-base font-bold ${isLocked ? 'text-slate-300' : theme.accent} pl-5 mt-1`}>
                                        ...외 {titleArray.length - 4}개의 학습 대기 중
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                    
                    <div className="shrink-0 self-end flex flex-col items-end gap-2.5">
                        {isBoxDone ? 
                            <button disabled className={`bg-white/70 text-slate-500 font-bold px-8 py-3.5 md:py-4 text-lg md:text-xl rounded-2xl shadow-sm opacity-90 cursor-not-allowed`}>
                                학습 전체 완료
                            </button> 
                        : isSelectedItem100 ?
                            <button disabled className={`bg-white/70 text-slate-500 font-bold px-8 py-3.5 md:py-4 text-lg md:text-xl rounded-2xl shadow-sm opacity-90 cursor-not-allowed`}>
                                {initialScore === 100 ? '💯 정답 완료' : '✅ 정정 완료'}
                            </button>
                        : isSelectedItemWaiting ?
                            <button disabled className="bg-white/60 text-slate-500 font-bold px-8 py-3.5 md:py-4 text-lg md:text-xl rounded-2xl shadow-sm cursor-not-allowed flex items-center gap-2">
                                <span>🔒</span> 확인 대기
                            </button>
                        : isLocked ?
                            <button disabled className="bg-white/50 text-slate-400 font-bold px-8 py-3.5 md:py-4 text-lg md:text-xl rounded-2xl shadow-sm cursor-not-allowed flex items-center gap-2 border border-white">
                                <span>🔒</span> 잠김
                            </button>
                        : 
                            <button disabled={isLoadingTask} onClick={() => onStart(typeKey, items[selectedIdx] || items[0] || null)} className={`${theme.btnBg} ${theme.btnText} font-bold px-8 py-3.5 md:py-4 text-lg md:text-xl rounded-2xl shadow-md border border-white/50 hover:shadow-lg hover:scale-105 transition-all${isLoadingTask ? ' opacity-70 animate-pulse' : ''}`}>
                                {isLoadingTask ? '⏳ 불러오는 중...' : (isSelectedItemFixing ? '오답 정정 시작하기' : '학습하기')}
                            </button>
                        }
                    </div>
                </div>
            </div>
        );
    };

    const renderOverdueCard = (className: string) => {
        const typeKey = 'overdue';
        const cState = blockState;
        const prog = progress;
        const items: PadPortalItem[] = prog.overdueList;
        const cardKey = `${className}-${typeKey}`;
        const selectedIdx = selectedTaskIdx[cardKey] || 0;
        const selectedItem: any = items[selectedIdx] || items[0] || {};
        const hasMultiple = items.length > 1;

        const isBoxDone = items.length === 0 || cState.overdue === '최종완료';
        
        const isExamClearedToProceed = cState.exam === '최종완료' || prog.hasAnyExamClearedToday || (prog.examList?.length || 0) === 0;
        const isLocked = !isBoxDone && !isExamClearedToProceed;

        const qCount = prog.overdueQCount || 0;
        const titleArray = items.map((it:any) => it.title);
        const pendingStacks = items.length;

        const theme = {
            label: '⏰ 미완료 과제',
            desc: '다음 수업 전까지 끝내지 못해 밀린 과제입니다.',
            bg: 'bg-gradient-to-br from-rose-200 to-rose-50',
            badge: 'bg-white/60 text-rose-900 border border-rose-200',
            btnBg: 'bg-white hover:bg-rose-50',
            btnText: 'text-rose-700',
            textColor: 'text-slate-600',
            accent: 'text-rose-800'
        };

        return (
            <div key={cardKey} className={`w-full h-full ${theme.bg} rounded-[2rem] p-8 md:p-10 shadow-xl relative overflow-hidden group flex flex-col justify-between transition-all duration-300 ${isLocked ? 'grayscale opacity-60 bg-slate-200' : ''}`}>
                {isLocked && <div className="absolute inset-0 bg-white/40 z-0"></div>}
                
                {isBoxDone && <span className={`absolute top-6 right-6 bg-white/90 text-slate-800 text-sm md:text-base font-bold px-4 py-2 rounded-full shadow-md z-20 border border-slate-100`}>✅ 밀린 과제 없음</span>}
                
                <div className="relative z-10 shrink-0">
                    <div className="flex flex-wrap items-center gap-2.5 mb-3 pr-[120px] md:pr-[220px]">
                        <span className={`text-sm md:text-base font-bold ${isLocked ? 'bg-white/60 text-slate-500 shadow-sm' : theme.badge} px-4 py-2 rounded-xl shadow-sm flex items-center`}>
                            {isLocked ? '🔒 잠김' : theme.label}
                        </span>
                        {pendingStacks > 1 && !isBoxDone && !isLocked && (
                            <span className="text-sm font-bold bg-white/60 text-slate-700 px-3 py-1.5 rounded-lg shadow-sm border border-white">
                                밀린 과제 {pendingStacks}건
                            </span>
                        )}
                    </div>
                    
                    <div className="absolute top-0 right-0 flex flex-col items-end gap-2 z-20 w-auto max-w-[55%] md:max-w-[300px]">
                        {!isBoxDone && qCount > 0 && <span className={`text-sm md:text-base font-bold ${isLocked ? 'text-slate-500 bg-white/50' : 'text-slate-700 bg-white/60'} px-3.5 py-1.5 rounded-lg whitespace-nowrap shadow-sm border border-white/50`}>남은 문제: {selectedItem.remain || qCount}</span>}
                        {hasMultiple && !isBoxDone && !isLocked && (
                            <select
                                value={selectedIdx}
                                onChange={(e) => onSelectTask(cardKey, Number(e.target.value))}
                                className="max-w-full w-[240px] text-xs md:text-sm font-bold bg-white/60 text-slate-800 border border-white/50 rounded-xl px-3 py-2 outline-none cursor-pointer truncate appearance-none hover:bg-white/80 transition-colors shadow-sm"
                                style={{ backgroundImage: `url("data:image/svg+xml;charset=US-ASCII,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22292.4%22%20height%3D%22292.4%22%3E%3Cpath%20fill%3D%22%23475569%22%20d%3D%22M287%2069.4a17.6%2017.6%200%200%200-13-5.4H18.4c-5%200-9.3%201.8-12.9%205.4A17.6%2017.6%200%200%200%200%2082.2c0%205%201.8%209.3%205.4%2012.9l128%20127.9c3.6%203.6%207.8%205.4%2012.8%205.4s9.2-1.8%2012.8-5.4L287%2095c3.5-3.5%205.4-7.8%205.4-12.8%200-5-1.9-9.2-5.5-12.8z%22%2F%3E%3C%2Fsvg%3E")`, backgroundRepeat: 'no-repeat', backgroundPosition: 'right 12px top 50%', backgroundSize: '10px auto' }}
                            >
                                {items.map((item: any, idx: number) => (
                                    <option key={idx} value={idx} className="text-slate-800 bg-white">
                                        {item.title} (남은 {item.remain}문제)
                                    </option>
                                ))}
                            </select>
                        )}
                    </div>
                    
                    <h3 className={`text-[26px] md:text-[32px] lg:text-[36px] font-bold mb-1.5 leading-tight ${isLocked ? 'text-slate-400' : 'text-slate-800'} pr-[80px] md:pr-[120px]`}>미완료 과제 클리닉</h3>
                    <p className={`text-sm md:text-base font-medium mt-0 mb-1.5 leading-snug ${isLocked ? 'text-slate-400' : theme.textColor} pr-[60px] md:pr-[10px]`}>
                        {isLocked ? '첫 번째 학습을 먼저 제출해주세요.' : theme.desc}
                    </p>
                </div>

                <div className="relative z-10 flex flex-1 min-h-0 items-stretch justify-between gap-4 mt-2">
                    <div className="flex-1 min-h-0 overflow-y-auto no-scrollbar flex flex-col justify-start pb-1">
                        {!isBoxDone && titleArray.length > 0 && (
                            <div className="flex flex-col gap-2">
                                {titleArray.slice(0, 4).map((t: string, idx: number) => (
                                    <div key={idx} className={`text-lg md:text-xl font-bold ${isLocked ? 'text-slate-400' : theme.accent} truncate flex items-center gap-3`} title={t}>
                                        <span className="w-2 h-2 rounded-full bg-current opacity-70 shrink-0"></span> <span className="truncate text-slate-700">{t}</span>
                                    </div>
                                ))}
                                {titleArray.length > 4 && (
                                    <div className={`text-sm md:text-base font-bold ${isLocked ? 'text-slate-300' : theme.accent} pl-5 mt-1`}>
                                        ...외 {titleArray.length - 4}개의 학습 대기 중
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                    
                    <div className="shrink-0 self-end flex flex-col items-end gap-2.5">
                        {isBoxDone ?
                            <button disabled className={`bg-white/70 text-slate-500 font-bold px-8 py-3.5 md:py-4 text-lg md:text-xl rounded-2xl shadow-sm opacity-90 cursor-not-allowed`}>밀린 과제 없음</button>
                        : isLocked ?
                            <button disabled className="bg-white/50 text-slate-400 font-bold px-8 py-3.5 md:py-4 text-lg md:text-xl rounded-2xl shadow-sm cursor-not-allowed flex items-center gap-2 border border-white">
                                <span>🔒</span> 잠김
                            </button>
                        :
                            <button disabled={isLoadingTask} onClick={() => onStart('overdue', items[selectedIdx] || items[0] || null)} className={`${theme.btnBg} ${theme.btnText} font-bold px-8 py-3.5 md:py-4 text-lg md:text-xl rounded-2xl shadow-md border border-white/50 hover:shadow-lg hover:scale-105 transition-all`}>학습하기</button>
                        }
                    </div>
                </div>
            </div>
        );
    };

    return (
        <PadScaleFrame>
        <div className="flex-1 min-h-0 flex flex-col bg-slate-50 font-['Pretendard'] overflow-hidden relative">
            <style dangerouslySetInnerHTML={{ __html: `
                .no-scrollbar::-webkit-scrollbar { display: none; }
                .no-scrollbar { -ms-overflow-style: none; scrollbar-width: none; }
            `}} />

            <nav className="bg-white px-8 py-4 flex justify-between items-center gap-6 whitespace-nowrap border-b border-slate-200 sticky top-0 z-30 shadow-sm shrink-0">
                <div className="flex items-center gap-8">
                    <div className="flex items-center">
                        <img src="https://kfwlmbwornivkrvoeqdh.supabase.co/storage/v1/object/public/system_images/logica_logo.png" alt="Logica" className="h-10 object-contain shrink-0" />
                    </div>
                </div>
                <div className="flex items-center gap-4 md:gap-5">
                                            <div className={`flex items-center gap-2 border rounded-full px-4 py-2 shadow-sm transition-colors ${isUrgent ? 'bg-rose-100 border-rose-300 animate-pulse' : 'bg-indigo-50 border-indigo-200'}`}>
                            <span className="text-indigo-500 text-base md:text-lg">🕐</span>
                            <span className="text-sm font-bold text-indigo-600 opacity-80">남은 시간</span>
                            <span className="text-xl md:text-2xl font-bold font-lexend text-indigo-600 tracking-wider">{remainingMs <= 0 ? '종료' : timeStr}</span>
                        </div>
                                            <button onClick={ctx.toggleAway} disabled={ctx.isCalling} className={`text-sm md:text-base font-bold rounded-full px-5 py-2.5 border shadow-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${ctx.isAway ? 'bg-amber-400 border-amber-400 text-amber-950' : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'}`}>
                            {ctx.isAway ? '↩️ 자리 복귀' : '🚶 화장실 다녀오기'}
                        </button>
                                            <button onClick={ctx.toggleCall} disabled={ctx.isAway} className={`text-sm md:text-base font-bold rounded-full px-5 py-2.5 border shadow-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${ctx.isCalling ? 'bg-rose-500 border-rose-500 text-white animate-pulse' : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'}`}>
                            {ctx.isCalling ? '🚨 부르기 취소' : '🙋 선생님 부르기'}
                        </button>

                    <button type="button" title="미리보기에서는 상점으로 이동하지 않습니다 (연습용 포인트)" className="flex items-center gap-2 bg-amber-50 border border-amber-200 rounded-full px-4 py-2.5 cursor-pointer hover:bg-amber-100 transition-colors shadow-sm">
                        <span className="text-sm md:text-base font-bold text-amber-700">나의 포인트</span>
                        <span className="text-amber-500 text-lg md:text-xl font-bold font-lexend">{ctx.points.toLocaleString()} P</span>
                    </button>
                    <div className="w-px h-8 bg-slate-200 mx-2"></div>
                    <div className="flex items-center gap-4">
                        <div className="text-right">
                            <p className="text-base md:text-lg font-bold text-slate-800">{student.name} 학생</p>
                            <p className="text-sm font-bold text-emerald-500 mt-0.5 max-w-[220px] truncate">{student.classes.join(', ')}</p>
                        </div>
                        <div className="w-12 h-12 shrink-0 rounded-full bg-indigo-200 text-indigo-800 flex items-center justify-center text-2xl shadow-sm border border-indigo-300">👦🏻</div>
                        
                        {ctx.endRequestStatus !== 'pending' ? (
                            <button onClick={ctx.toggleEndRequest} className="text-sm md:text-base font-bold text-white bg-slate-700 hover:bg-slate-800 border border-slate-600 rounded-full px-6 py-3 transition-colors shadow-md flex items-center gap-2 whitespace-nowrap">
                                👋 오늘 공부 끝내기
                            </button>
                        ) : (
                            <button onClick={ctx.toggleEndRequest} className="text-sm md:text-base font-bold text-amber-700 bg-amber-100 border border-amber-300 rounded-full px-5 py-3 animate-pulse shadow-sm whitespace-nowrap">
                                ⏳ 끝내기 취소
                            </button>
                        )}
                    </div>
                </div>
            </nav>

            <main className="w-full max-w-[1600px] mx-auto p-8 lg:p-12 flex-1 flex flex-col min-h-0">
                {student.classes.length > 0 && (
                    <section className="flex flex-col flex-1 min-h-0">
                        <div className="flex items-center gap-5 mb-8 shrink-0">
                            <h2 className="text-3xl md:text-[40px] font-bold text-slate-800 flex items-center gap-4">🚀 오늘의 학습 클리닉</h2>
                            {student.classes.length > 1 && student.classes.map((cls) => {
                                const totalPending = countPending(cls);
                                return (
                                    <button key={cls} onClick={() => onSelectClass(cls)} className={`relative text-base md:text-xl font-bold px-6 py-2.5 rounded-full shadow-sm transition-colors inline-flex items-center gap-2 ${selectedClass === cls ? 'bg-indigo-400 text-white border-transparent' : 'bg-white border border-slate-200 text-slate-500 hover:bg-slate-50'}`}>
                                        <span>🏫</span>{cls}
                                        {totalPending > 0 && (
                                            <span className="absolute -top-2 -right-2 flex h-6 w-6 items-center justify-center rounded-full bg-rose-400 text-xs font-bold text-white shadow-sm ring-2 ring-white">
                                                {totalPending > 99 ? '99+' : totalPending}
                                            </span>
                                        )}
                                    </button>
                                );
                            })}
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 grid-rows-2 gap-8 lg:gap-10 flex-1 min-h-0">
                            {renderCard('exam', selectedClass)}
                            {renderCard('hw', selectedClass)}
                            {renderOverdueCard(selectedClass)}
                            {renderCard('print', selectedClass)}
                        </div>
                    </section>
                )}
            </main>

            {ctx.toast && (
                <div className="absolute bottom-6 left-1/2 -translate-x-1/2 bg-slate-800 text-white text-base font-bold px-6 py-4 rounded-xl shadow-lg z-[80]">
                    {ctx.toast}
                </div>
            )}
        </div>
        </PadScaleFrame>
    );
}
