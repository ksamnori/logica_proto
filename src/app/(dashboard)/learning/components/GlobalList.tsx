// src/app/(dashboard)/learning/components/GlobalList.tsx
"use client";

import React from "react";
import LearningRow, { statusToneOf } from "./LearningRow";
import { isAwaitingTeacherVerification } from "@/lib/clinicGradingVerify";

const unwrap = (obj: any) => Array.isArray(obj) ? obj[0] : obj;

interface GlobalListProps {
  currentView: any;
  activeTab: string;
  globalList: any[];
  isLoading: boolean;
  globalSelectedBlocks: string[];
  handleSelectAllGlobal: () => void;
  handleBulkCompleteGlobal: () => void;
  handleBulkHoldGlobal?: () => void;
  handleBulkDeleteGlobal: () => void;
  handleExtractCommonHomework: () => void; 
  handleViewChange: (view: any) => void;
  toggleGlobalSelection: (id: string) => void;
  formatDateLabel: (dateStr: string, includeTime?: boolean) => string;
  handleForceComplete: (e: React.MouseEvent, type: string, id: string, targetStudentId: string) => void;
  handleToggleHoldItem?: (e: React.MouseEvent, type: string, id: string | number, targetStudentId: string, currentStatus: string) => void;
  handleUncompleteItem?: (e: React.MouseEvent, type: string, id: string | number, targetStudentId: string, awaitingReview?: boolean) => void;
  handleDeleteExam: (assignmentId: string, studentId: string) => void;
  handleDeleteHomework: (hwId: string, studentId: string) => void;
  handleDeletePrint: (assignmentId: string, examId: string, studentId: string) => void;
  handleDeleteRawIncArchive?: (month: string, studentId: string, isArchive: boolean) => void;
  handlePrintItem: (e: React.MouseEvent, type: string, masterId: any, targetQuestions?: any[], title?: string, subTitle?: string) => void; 
  handleEditHomeworkToStep2?: (e: React.MouseEvent, type: string, hwId: any, targetQuestions?: any[], title?: string, subTitle?: string, studentName?: string, studentId?: string, classId?: string) => void; 
  handleEditExamToStep2?: (e: React.MouseEvent, assignId: any, masterId: any, title: string, subTitle: string, studentName: string, studentId: string, classId: string, examType: string) => void; 
  handleBulkPrintAction: (items: any[]) => void; 
  handleRenameItem: (e: React.MouseEvent, type: string, realId: string, masterId: string | null, currentTitle: string) => void; 
  openRawIncManageModal: (studentId: string, studentName: string, month: string) => void;
  handleEditRawIncorrectToStep2: (e: React.MouseEvent, targetQuestions: any[], title: string, studentName: string, studentId: string, classId: string) => void;
}

export default function GlobalList({
  currentView, activeTab, globalList, isLoading, globalSelectedBlocks, handleSelectAllGlobal,
  handleBulkCompleteGlobal, handleBulkHoldGlobal, handleBulkDeleteGlobal, handleExtractCommonHomework, handleViewChange, toggleGlobalSelection,
  formatDateLabel, handleForceComplete, handleToggleHoldItem, handleUncompleteItem, handleDeleteExam, handleDeleteHomework, handleDeletePrint, handleDeleteRawIncArchive, handlePrintItem, handleEditHomeworkToStep2, handleEditExamToStep2,
  handleBulkPrintAction, handleRenameItem, openRawIncManageModal, handleEditRawIncorrectToStep2
}: GlobalListProps) {
  
  const handleBulkPrint = () => {
    const selectedItems = globalList.filter((res, idx) => {
      const safeId = res.assignment_id || res.homework_id || `temp_${idx}`;
      const itemId = activeTab === 'EXAM' ? `exam_${safeId}_${res.student_id}` 
                   : activeTab === 'QUARTERLY' ? `quarterly_${safeId}_${res.student_id}`
                   : activeTab === 'INCORRECT' ? `print_${safeId}_${res.student_id}`
                   : activeTab === 'SIMILAR' ? `similar_${safeId}_${res.student_id}`
                   : activeTab === 'OVERDUE' ? `overdue_${safeId}_${res.student_id}`
                   : activeTab === 'ARCHIVE' ? `archive_${res.realId}_${res.student_id}`
                   : activeTab === 'RAW_INCORRECT' ? `raw_inc_${res.realId}_${res.student_id}`
                   : res.is_exam_hw ? `hw_exam_${safeId}_${res.student_id}` : `hw_${safeId}_${res.student_id}`;
      return globalSelectedBlocks.includes(itemId);
    });

    if (selectedItems.length === 0) return;

    const printItems = selectedItems.map((res) => {
      const m = activeTab === 'HOMEWORK' && !res.is_exam_hw ? {} : unwrap(res.exam_master) || {};
      const hw = activeTab === 'HOMEWORK' && !res.is_exam_hw ? res.homework_assignment || {} : {};
      
      const rawTitle = (activeTab === 'HOMEWORK' && !res.is_exam_hw ? hw?.homework_title : m?.title) || '제목 없음';
      const titleStr = rawTitle.replace(/^\[시스템\]\s*/, '');
      
      return {
        printType: res.type || (activeTab === 'EXAM' || activeTab === 'QUARTERLY' ? 'exam' : activeTab === 'HOMEWORK' && !res.is_exam_hw ? 'hw' : activeTab === 'INCORRECT' ? 'print' : activeTab === 'SIMILAR' ? 'similar' : 'overdue'),
        masterId: res.masterId || m?.exam_id,
        targetQuestions: res.target_questions || hw.target_questions,
        title: titleStr,
        subTitle: res.subTitle || ''
      };
    });

    handleBulkPrintAction(printItems);
  };

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 shrink-0 shadow-sm z-10 flex flex-col gap-2">
        <div className="flex justify-between items-center">
          <div>
            <h2 className="text-[14px] font-bold text-slate-800 flex items-center gap-1.5">
              {currentView.type === 'CLASS' ? (
                <span className="text-brand">📌 [{currentView.className}] 반 {activeTab === 'EXAM' ? '주간/중간테스트 목록' : activeTab === 'QUARTERLY' ? '분기평가 목록' : activeTab === 'HOMEWORK' ? '과제 목록' : activeTab === 'INCORRECT' ? '오답 목록' : activeTab === 'SIMILAR' ? '오답유사 목록' : activeTab === 'RAW_INCORRECT' ? '누적 원본 오답 목록' : activeTab === 'ARCHIVE' ? '해결된 오답 목록' : '미완료 과제 목록'}</span> 
              ) : (
                <span className="text-brand">🌐 학원 전체 {activeTab === 'EXAM' ? '주간/중간테스트 목록' : activeTab === 'QUARTERLY' ? '분기평가 목록' : activeTab === 'HOMEWORK' ? '과제 목록' : activeTab === 'INCORRECT' ? '오답 목록' : activeTab === 'SIMILAR' ? '오답유사 목록' : activeTab === 'RAW_INCORRECT' ? '누적 원본 오답 목록' : activeTab === 'ARCHIVE' ? '해결된 오답 목록' : '미완료 과제 목록'}</span> 
              )}
            </h2>
            <p className="text-xs font-bold text-slate-500 mt-0.5">배부된 전체 목록을 최신순으로 확인하고 수정합니다.</p>
          </div>
        </div>

        <div className="flex flex-wrap justify-between items-center gap-2 bg-white p-1.5 rounded-lg border border-slate-200 shadow-sm mt-0.5">
          <label className="flex items-center gap-1.5 cursor-pointer pl-1.5 whitespace-nowrap shrink-0">
            <input type="checkbox" checked={globalList.length > 0 && globalSelectedBlocks.length === globalList.length} onChange={handleSelectAllGlobal} className="w-4 h-4 accent-rose-500 shrink-0" />
            <span className="text-[12px] font-bold text-slate-700 whitespace-nowrap">전체 선택</span>
          </label>
          <div className="flex items-center gap-1.5 flex-wrap">
            {activeTab === 'HOMEWORK' && globalSelectedBlocks.length >= 2 && (
              <button onClick={handleExtractCommonHomework} className="px-3 py-1 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100 font-bold text-xs transition-colors whitespace-nowrap shrink-0 shadow-sm mr-1 animate-pulse">
                🔗 공통 과제 분리
              </button>
            )}
            {activeTab !== 'ARCHIVE' && activeTab !== 'RAW_INCORRECT' && handleBulkHoldGlobal && (
              <button
                onClick={handleBulkHoldGlobal}
                disabled={globalSelectedBlocks.length === 0}
                title="완료 처리하지 않고 학생 대시보드·태블릿 포털에서만 잠시 숨깁니다"
                className="px-2.5 py-1 rounded bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100 font-bold text-xs transition-colors disabled:opacity-40 whitespace-nowrap shrink-0"
              >
                ⏸️ 선택 보류 ({globalSelectedBlocks.length})
              </button>
            )}
            <button onClick={handleBulkCompleteGlobal} disabled={globalSelectedBlocks.length === 0} className="px-2.5 py-1 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 font-bold text-xs transition-colors disabled:opacity-40 whitespace-nowrap shrink-0">
              ✅ 선택 완료처리 ({globalSelectedBlocks.length})
            </button>
            <button onClick={handleBulkDeleteGlobal} disabled={globalSelectedBlocks.length === 0} className="px-2.5 py-1 rounded bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-100 font-bold text-xs transition-colors disabled:opacity-40 whitespace-nowrap shrink-0">
              🗑️ 선택 삭제 ({globalSelectedBlocks.length})
            </button>
            
            <button onClick={handleBulkPrint} disabled={globalSelectedBlocks.length === 0} className="px-2.5 py-1 rounded bg-sky-50 text-sky-700 border border-sky-200 hover:bg-sky-100 font-bold text-xs transition-colors disabled:opacity-40 whitespace-nowrap shrink-0 shadow-sm">
              🖨️ 선택 한 장에 모아 출력 ({globalSelectedBlocks.length})
            </button>
          </div>
        </div>
      </div>
      
      <div className="flex-1 overflow-y-auto custom-scroll p-4 bg-slate-50/50">
        {isLoading ? (
          <div className="text-center font-bold text-slate-400 py-10 text-[12px]">전체 목록을 불러오는 중입니다...</div>
        ) : globalList.length === 0 ? (
          <div className="text-center font-bold text-slate-400 py-10 text-[12px]">배부된 기록이 없습니다.</div>
        ) : (
          <div className="space-y-2.5 pb-20">
            {globalList.map((res: any, idx: number) => {
              const m = activeTab === 'HOMEWORK' && !res.is_exam_hw ? {} : unwrap(res.exam_master) || {};
              const hw = activeTab === 'HOMEWORK' && !res.is_exam_hw ? res.homework_assignment || {} : {};
              
              const studentName = res.student?.name || unwrap(res.student)?.name || '알수없음';
              const className = res.class_name || unwrap(res.class)?.name || '반 미지정';
              
              const safeId = res.assignment_id || res.homework_id || `temp_${idx}`;
              const itemId = activeTab === 'EXAM' ? `exam_${safeId}_${res.student_id}` 
                           : activeTab === 'QUARTERLY' ? `quarterly_${safeId}_${res.student_id}`
                           : activeTab === 'INCORRECT' ? `print_${safeId}_${res.student_id}`
                           : activeTab === 'SIMILAR' ? `similar_${safeId}_${res.student_id}`
                           : activeTab === 'OVERDUE' ? `overdue_${safeId}_${res.student_id}`
                           : activeTab === 'ARCHIVE' ? `archive_${res.realId}_${res.student_id}`
                           : activeTab === 'RAW_INCORRECT' ? `raw_inc_${res.realId}_${res.student_id}`
                           : res.is_exam_hw ? `hw_exam_${safeId}_${res.student_id}` : `hw_${safeId}_${res.student_id}`;
              const isSelected = globalSelectedBlocks.includes(itemId);
              
              let statusStr = res.status || '미제출';
              const isCompleted = ['채점완료', '제출완료', '완료', '최종완료'].includes(statusStr); 

              let statusBadge = "bg-slate-100 text-slate-500";
              if(['미응시', '응시전', '미제출'].includes(statusStr)) statusBadge = "bg-rose-50 text-rose-500 border border-rose-100";
              else if(isCompleted) statusBadge = "bg-slate-300 text-slate-700 border border-slate-400";
              else statusBadge = "bg-amber-50 text-amber-600 border border-amber-100";

              let typeBadge = res.type === 'archive' ? "📦 보존됨" : res.type === 'raw_inc' ? "🔥 원본오답" : activeTab === 'EXAM' ? "📝 주간/중간테스트" : activeTab === 'QUARTERLY' ? "📅 분기평가" : activeTab === 'INCORRECT' ? "✕ 오답" : activeTab === 'SIMILAR' ? "🔄 오답유사" : activeTab === 'OVERDUE' ? "⏰ 미완료과제" : res.is_exam_hw ? "📝 문제지 과제" : "📚 교재 과제";
              let typeColor = res.type === 'archive' ? "bg-slate-700 text-amber-400 border-slate-600" : res.type === 'raw_inc' ? "bg-rose-800 text-rose-100 border-rose-700" : activeTab === 'EXAM' ? "bg-blue-100 text-blue-700 border-blue-200" : activeTab === 'QUARTERLY' ? "bg-fuchsia-100 text-fuchsia-700 border-fuchsia-200" : activeTab === 'INCORRECT' ? "bg-emerald-100 text-emerald-700 border-emerald-200" : activeTab === 'SIMILAR' ? "bg-violet-100 text-violet-700 border-violet-200" : activeTab === 'OVERDUE' ? "bg-rose-100 text-rose-700 border-rose-200" : "bg-amber-100 text-amber-700 border-amber-200";
              
              let rawTitle = (activeTab === 'HOMEWORK' && !res.is_exam_hw ? hw?.homework_title : m?.title) || '제목 없음';
              if (res.type === 'archive' || res.type === 'raw_inc') rawTitle = res.title;
              let titleStr = rawTitle.replace(/^\[시스템\]\s*/, '');
              let totalQ = res.totalQ ?? (activeTab === 'HOMEWORK' ? res.totalQ : (m.title ? m.total_questions : 0));
              let createdDate = res.sort_date || res.created_at;

              const rowBgClass = isSelected 
                ? 'border-rose-400 bg-rose-50/30 shadow-rose-100' 
                : isCompleted 
                  ? 'bg-slate-200/60 border-slate-300 text-slate-600 hover:bg-slate-200/80' 
                  : 'bg-white border-slate-200 hover:border-brand';

              const eType = m?.exam_type || '';
              let detailHref = '';
              if (activeTab === 'HOMEWORK' && !res.is_exam_hw) {
                detailHref = `/homework/review?homework_id=${hw.homework_id}&student_id=${res.student_id}`;
              } else if (
                activeTab === 'QUARTERLY' ||
                eType.includes('분기테스트') ||
                eType.includes('분기평가') ||
                eType.includes('입학테스트') ||
                eType.includes('진단평가')
              ) {
                detailHref = `/admission/review?assignment_id=${res.assignment_id}&student_id=${res.student_id}`;
              } else {
                detailHref = `/homework/review?assignment_id=${res.assignment_id}&student_id=${res.student_id}&is_exam_hw=true`;
              }

              const finalOCount = res.oCount ?? (res.rawAnswers ? res.rawAnswers.filter((a: any) => ['O', 'RO', 'TO', 'a', 'b', 'c'].includes(a.grading_code)).length : 0);
              const finalTcCount = res.tcCount ?? (res.rawAnswers ? res.rawAnswers.filter((a: any) => a.grading_code === 'TC').length : 0);
              const finalXCount = res.xCount ?? (res.rawAnswers ? res.rawAnswers.filter((a: any) => ['X', 'TX', '☆', 'B', 'x', 'y', 'z', 'p', 'q'].includes(a.grading_code)).length : 0);

              let inferredType = res.type || (activeTab === 'EXAM' || activeTab === 'QUARTERLY' ? 'exam' : activeTab === 'HOMEWORK' && !res.is_exam_hw ? 'hw' : activeTab === 'INCORRECT' ? 'print' : activeTab === 'SIMILAR' ? 'similar' : 'overdue');
              const rId = inferredType === 'hw' ? hw.homework_id : res.assignment_id;

              // 종류 배지: 같은 탭 안에서 종류가 섞일 때만 표시 (과제 탭, 원본오답·보존됨)
              const showType = activeTab === 'HOMEWORK' || res.type === 'archive' || res.type === 'raw_inc';
              const typeText = res.type === 'archive' ? '보존됨' : res.type === 'raw_inc' ? '원본오답' : res.is_exam_hw ? '문제지 과제' : '교재 과제';
              const typeCls = res.type === 'archive' ? 'bg-slate-200 text-slate-700 border-slate-300' : res.type === 'raw_inc' ? 'bg-rose-100 text-rose-700 border-rose-200' : res.is_exam_hw ? 'bg-sky-100 text-sky-700 border-sky-200' : 'bg-amber-100 text-amber-700 border-amber-200';
              const isRawLike = res.type === 'raw_inc' || res.type === 'archive';
              const isPlainHw = activeTab === 'HOMEWORK' && !res.is_exam_hw;
              const completeKind = res.type === 'raw_inc' ? 'raw_inc' : res.type === 'archive' ? 'archive' : isPlainHw ? 'hw' : activeTab === 'INCORRECT' ? 'print' : activeTab === 'SIMILAR' ? 'similar' : activeTab === 'OVERDUE' ? 'overdue' : 'exam';
              const completeTargetId = isRawLike ? res.realId : (isPlainHw ? hw.homework_id : res.assignment_id);
              // 시간제 평가의 '제출완료' = 관제탑 채점 확인 대기 (오답프린트·과제·원본오답은 제외)
              const isAwaitingVerify = !isRawLike && !isPlainHw && isAwaitingTeacherVerification(statusStr, m);
              const printKind = isRawLike ? 'raw_inc' : res.type || (activeTab === 'EXAM' || activeTab === 'QUARTERLY' ? 'exam' : isPlainHw ? 'hw' : activeTab === 'INCORRECT' ? 'print' : activeTab === 'SIMILAR' ? 'similar' : 'overdue');

              return (
                <LearningRow
                  key={`${itemId}_${idx}`}
                  selected={isSelected}
                  completed={isCompleted}
                  onToggle={() => toggleGlobalSelection(itemId)}
                  leadName={studentName}
                  title={titleStr}
                  typeLabel={showType ? typeText : undefined}
                  typeClass={typeCls}
                  classCode={className}
                  date={createdDate}
                  totalQ={totalQ || 0}
                  oCount={finalOCount}
                  tcCount={finalTcCount}
                  xCount={finalXCount}
                  status={statusStr}
                  statusTone={statusToneOf(statusStr, isCompleted, activeTab === 'OVERDUE')}
                  awaitingReview={isAwaitingVerify}
                  onHoldToggle={!isRawLike && handleToggleHoldItem ? (e) => handleToggleHoldItem(e, completeKind, completeTargetId, res.student_id, statusStr) : undefined}
                  onComplete={(e) => handleForceComplete(e, completeKind, completeTargetId, res.student_id)}
                  onUncomplete={!isRawLike && handleUncompleteItem ? (e) => handleUncompleteItem(e, completeKind, completeTargetId, res.student_id, isAwaitingVerify) : undefined}
                  primary={isRawLike
                    ? { label: '문제 보기', tone: 'danger', onClick: (e) => handlePrintItem(e, 'raw_inc', null, res.target_questions || hw.target_questions, titleStr, res.subTitle) }
                    : { label: '상세', onClick: () => { window.location.href = detailHref; } }}
                  menu={[
                    { label: '문항 확인 및 개별 삭제', hidden: res.type !== 'raw_inc', onClick: () => openRawIncManageModal(res.student_id, studentName, res.realId) },
                    { label: '이름 변경', hidden: isRawLike, onClick: (e) => handleRenameItem(e, inferredType, rId, m?.exam_id, titleStr) },
                    isRawLike
                      ? { label: '맞춤 오답 다시 출제', onClick: (e) => handleEditRawIncorrectToStep2?.(e, res.target_questions, titleStr, studentName, res.student_id, res.class_id) }
                      : !isPlainHw
                        ? { label: '문제 수정', onClick: (e) => handleEditExamToStep2?.(e, res.assignment_id, m?.exam_id, titleStr, res.subTitle, studentName, res.student_id, res.class_id, m?.exam_type) }
                        : { label: '과제 문항 수정', onClick: (e) => handleEditHomeworkToStep2?.(e, res.type, hw.homework_id, res.target_questions || hw?.target_questions, titleStr, res.subTitle, studentName, res.student_id, res.class_id) },
                    { label: '문제 보기 및 출력', onClick: (e) => handlePrintItem(e, printKind, res.masterId || m?.exam_id, res.target_questions || hw.target_questions, titleStr, res.subTitle) },
                    { label: '삭제', danger: true, onClick: () => { isRawLike ? handleDeleteRawIncArchive?.(res.realId, res.student_id, res.type === 'archive') : isPlainHw ? handleDeleteHomework(hw.homework_id, res.student_id) : (activeTab === 'INCORRECT' || activeTab === 'SIMILAR') ? handleDeletePrint(res.assignment_id, m?.exam_id, res.student_id) : handleDeleteExam(res.assignment_id, res.student_id); } },
                  ]}
                />
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}