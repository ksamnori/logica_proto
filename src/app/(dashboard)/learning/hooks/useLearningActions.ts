// src/app/(dashboard)/learning/hooks/useLearningActions.ts
import { supabase, CLINIC_ROOM } from "@/lib/supabase";
import { StudentInfo, ViewState, TabType } from "../types";
import { toast } from "react-toastify";
import {
  renameHomeworkAssignmentAction,
  deleteHomeworkAssignmentAction,
  forceCompleteHomeworkBatchAction,
  updateLearningPortalExposureAction,
} from "@/app/actions/auth"; 
import { triggerRealtimeQuestionCalibration } from "@/lib/questionRateCalibrationClient";
import { sanitizeExamItemsAction } from "@/app/actions/clinicActions";
import {
  clearExamBuilderSessionKeys,
  dedupeExamItems,
  normalizeExamQuestionId,
} from "@/lib/examItemIntegrity";

// 🌟 학습관리에서 채점 확인(제출완료 → 채점확정/최종완료) 시, 관제탑을 거치지 않았더라도
//    1) 학생 태블릿에 force_refresh 신호를 보내 '채점 결과 확인 중' 화면을 즉시 갱신하고
//    2) 관제탑(/supervisor)·조교 패드의 '채점 검수 대기' 목록에서도 바로 빠지도록 grading_verified 신호를 전송합니다.
async function broadcastLearningGradingConfirmed(params: {
  studentId: string;
  assignmentId: number;
  finalStatus: string;
}) {
  if (typeof window === "undefined") return;
  const tenantId = localStorage.getItem("logica_tenant_id") || "hq";
  const channelName = `${CLINIC_ROOM}_${tenantId}`;
  const verifierName =
    localStorage.getItem("logica_instructor_name") || localStorage.getItem("logica_ta_name") || "선생님";
  const existing = supabase.getChannels().find((ch) => ch.topic === `realtime:${channelName}`);
  const ch = existing || supabase.channel(channelName);
  const isTemp = !existing;
  try {
    if (isTemp) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 4000);
        ch.subscribe((status: string) => {
          if (status === "SUBSCRIBED" || status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    }
    const nowIso = new Date().toISOString();
    await ch.send({
      type: "broadcast",
      event: "ta_action",
      payload: { seat: null, studentId: params.studentId, action: "force_refresh", timestamp: Date.now() },
    });
    await ch.send({
      type: "broadcast",
      event: "ta_action",
      payload: {
        seat: null,
        studentId: params.studentId,
        action: "grading_verified",
        assignmentId: params.assignmentId,
        verifierName: `${verifierName}(학습관리)`,
        taName: verifierName,
        verifiedAt: nowIso,
        examTitle: params.finalStatus === "최종완료" ? "채점 확인 · 최종완료" : "채점 확인 · 오답 고치기",
        timestamp: Date.now(),
      },
    });
  } catch (err) {
    console.warn("[학습관리] 채점 확인 실시간 신호 전송 실패 (DB 상태는 정상 반영됨)", err);
  } finally {
    if (isTemp) {
      setTimeout(() => {
        try { supabase.removeChannel(ch); } catch {}
      }, 1500);
    }
  }
}

interface ActionProps {
  currentView: ViewState;
  activeTab: TabType | string; 
  allStudentsList: StudentInfo[];
  selectedBlocks: string[];
  setSelectedBlocks: React.Dispatch<React.SetStateAction<string[]>>;
  globalSelectedBlocks: string[];
  setGlobalSelectedBlocks: React.Dispatch<React.SetStateAction<string[]>>;
  setIsLoading: (val: boolean) => void;
  setIsGeneratingPrint: (val: boolean) => void;
  setDateFilter: (val: 'ALL' | '1W' | '1M') => void;
  fetchStudentTimeline: (sId: string, cId: string, all: StudentInfo[]) => void;
  fetchGlobalListForTab: (tab: TabType | string, all: StudentInfo[]) => void; 
  fetchStatsForTab: (all: StudentInfo[], targetStudentIds?: string[]) => void; 
}

const safeParseIds = (raw: any): number[] => {
  if (!raw) return [];
  try {
    let val = raw;
    if (typeof val === 'string') {
      if (val === "null" || val.trim() === "") return [];
      val = JSON.parse(val);
    }
    if (Array.isArray(val)) return val.map(Number);
  } catch (err) {
    return [];
  }
  return [];
};

const purgeOldSession = () => {
  clearExamBuilderSessionKeys();
};

export function useLearningActions({
  currentView, activeTab, allStudentsList,
  selectedBlocks, setSelectedBlocks, globalSelectedBlocks, setGlobalSelectedBlocks,
  setIsLoading, setIsGeneratingPrint, setDateFilter,
  fetchStudentTimeline, fetchGlobalListForTab, fetchStatsForTab
}: ActionProps) {

  const handleExtractCommonHomework = async () => {
    try {
      const listToUse = currentView.type === 'STUDENT' ? selectedBlocks : globalSelectedBlocks;
      const isStudentView = currentView.type === 'STUDENT';
      
      if (listToUse.length < 2) {
        toast.warning("공통 문항을 추출할 2개 이상의 과제를 선택해주세요.");
        return;
      }
      
      const hwIds = listToUse.map(b => b.startsWith('hw_exam_') ? b.split('_')[2] : b.split('_')[1]);
      
      if (!hwIds || hwIds.length === 0) {
        toast.warning("분리할 과제 정보를 찾을 수 없습니다. 올바른 항목을 선택해주세요.");
        return;
      }

      setIsLoading(true);

      const { data: assignments, error } = await supabase.from('homework_assignment')
        .select('homework_id, target_questions, is_exam_hw')
        .in('homework_id', hwIds);
        
      if (error || !assignments || assignments.length === 0) {
        toast.error("과제 정보를 정상적으로 불러올 수 없습니다.");
        setIsLoading(false);
        return;
      }

      const isMixed = assignments.some(a => a.is_exam_hw) && assignments.some(a => !a.is_exam_hw);
      if (isMixed) {
        toast.error("교재 기반 과제와 문제지 기반 과제는 함께 병합할 수 없습니다. 같은 종류끼리만 선택해주세요.");
        setIsLoading(false);
        return;
      }

      let allQuestions: any[] = [];
      
      assignments.forEach(a => {
        let tq = typeof a.target_questions === 'string' ? JSON.parse(a.target_questions) : a.target_questions;
        if (Array.isArray(tq)) allQuestions.push(...tq);
      });
      
      const counts: Record<string, number> = {};
      allQuestions.forEach(q => counts[q] = (counts[q] || 0) + 1);
      
      const commonQuestions = Object.keys(counts).filter(q => counts[q] === assignments.length);
      
      if (commonQuestions.length === 0) {
        setIsLoading(false);
        toast.error("선택된 과제들 사이에 공통된 문항이 없습니다.");
        return;
      }

      sessionStorage.clear();
      
      if (assignments[0].is_exam_hw) {
        sessionStorage.setItem('examQuestions', JSON.stringify(commonQuestions.map(String)));
        sessionStorage.setItem('examTitle', '[병합] 오답 및 유사 문제 프린트');
        sessionStorage.setItem('examType', '과제프린트');
        
        if (isStudentView) {
          sessionStorage.setItem('clinicTargetStudentId', currentView.studentId);
          sessionStorage.setItem('clinicTargetClassId', currentView.classId || '');
          sessionStorage.setItem('isClinicMode', 'true');
        } else {
          sessionStorage.setItem('isClinicMode', 'false');
        }
        window.location.href = '/exam/step2';
      } else {
        sessionStorage.setItem('examQuestions', JSON.stringify(commonQuestions.map(String)));
        sessionStorage.setItem('examTitle', '[병합] 복습 및 오답 교재 과제');
        sessionStorage.setItem('examType', '과제프린트');
        
        if (isStudentView) {
          sessionStorage.setItem('clinicTargetStudentId', currentView.studentId);
          sessionStorage.setItem('clinicTargetClassId', currentView.classId || '');
          sessionStorage.setItem('isClinicMode', 'true');
        } else {
          sessionStorage.setItem('isClinicMode', 'false');
        }
        window.location.href = '/exam/step2';
      }
      
    } catch (err: any) {
      console.error(err);
      toast.error(err.message || "오류가 발생했습니다.");
      setIsLoading(false);
    }
  };

  const handleBulkCompleteGlobal = async () => {
    if (globalSelectedBlocks.length === 0) return;
    if (!confirm(`선택한 ${globalSelectedBlocks.length}개의 항목을 강제로 '채점완료' 처리하시겠습니까?`)) return;
    setIsLoading(true);
    try {
      const affectedStudentIds = Array.from(new Set(globalSelectedBlocks.map(b => b.split('_').pop()!).filter(Boolean)));
      
      for (const block of globalSelectedBlocks) {
        if (block.startsWith('raw_inc_')) {
          const parts = block.split('_');
          const month = parts[2];
          const sId = parts[3];
          await resolveRawIncMonth(month, sId);
        } else if (block.startsWith('archive_')) {
          continue;
        } else if (block.startsWith('exam_') || block.startsWith('quarterly_') || block.startsWith('print_') || block.startsWith('similar_') || block.startsWith('overdue_') || block.startsWith('hw_exam_')) {
          const aId = block.startsWith('hw_exam_') ? block.split('_')[2] : block.split('_')[1];
          if (!aId || isNaN(Number(aId))) continue;
          const { error } = await supabase.from('exam_assignment').update({ status: '채점완료' }).eq('assignment_id', Number(aId));
          if (error) throw error;
        } else if (block.startsWith('hw_')) {
          const hwId = Number(block.split('_')[1]);
          const stId = block.split('_')[2];
          const fcRes = await forceCompleteHomeworkBatchAction({
            items: [{ homeworkId: hwId, studentId: stId }],
            clientTenantId: localStorage.getItem('logica_tenant_id') || undefined,
          });
          if (!fcRes.success) throw new Error(fcRes.message || '과제 완료 처리 실패');
        }
      }
      toast.success("✅ 선택 항목이 일괄 완료처리 되었습니다.");
      setGlobalSelectedBlocks([]);
      fetchGlobalListForTab(activeTab, allStudentsList);
      
      fetchStatsForTab(allStudentsList, affectedStudentIds);
    } catch(e: any) {
      console.error(e);
      toast.error("처리 중 오류가 발생했습니다.");
      setIsLoading(false);
    }
  };

  const handleBulkDeleteGlobal = async () => {
    if (globalSelectedBlocks.length === 0) return;
    if (!confirm(`선택한 ${globalSelectedBlocks.length}개의 항목을 완전히 삭제하시겠습니까?`)) return;
    setIsLoading(true);
    try {
      const affectedStudentIds = Array.from(new Set(globalSelectedBlocks.map(b => b.split('_').pop()!).filter(Boolean)));

      for (const block of globalSelectedBlocks) {
        // 🔥 원본 오답 & 해결된 오답 덩어리 영구 파기 로직
        if (block.startsWith('raw_inc_') || block.startsWith('archive_')) {
          const isArchive = block.startsWith('archive_');
          const parts = block.split('_');
          let month = '';
          let sId = '';
          if (isArchive) { month = parts[1]; sId = parts[2]; }
          else { month = parts[2]; sId = parts[3]; }

          if (month !== 'Unknown') {
            const [y, m] = month.split('-').map(Number);
            const start = `${month}-01T00:00:00.000+09:00`;
            const nextD = new Date(y, m, 1);
            const end = `${nextD.getFullYear()}-${String(nextD.getMonth()+1).padStart(2,'0')}-01T00:00:00.000+09:00`;

            if (isArchive) {
              await supabase.from('student_incorrect_record').delete().eq('student_id', sId).not('resolved_at', 'is', null).gte('resolved_at', start).lt('resolved_at', end);
            } else {
              await supabase.from('student_incorrect_record').delete().eq('student_id', sId).is('resolved_at', null).gte('created_at', start).lt('created_at', end);
            }
          }
        }
        else if (block.startsWith('exam_') || block.startsWith('quarterly_') || block.startsWith('hw_exam_')) {
          const aId = block.startsWith('hw_exam_') ? block.split('_')[2] : block.split('_')[1];
          await supabase.from('student_answer').delete().eq('exam_assignment_id', aId);
          await supabase.from('exam_assignment').delete().eq('assignment_id', aId);
        } else if (block.startsWith('print_') || block.startsWith('similar_') || block.startsWith('overdue_')) {
          const assignId = block.split('_')[1];
          const {data} = await supabase.from('exam_assignment').select('exam_id').eq('assignment_id', assignId).single();
          if(data) {
             await supabase.from('student_answer').delete().eq('exam_assignment_id', assignId);
             await supabase.from('exam_assignment').delete().eq('assignment_id', assignId);
             await supabase.from('exam_item').delete().eq('exam_id', data.exam_id);
             await supabase.from('exam_master').delete().eq('exam_id', data.exam_id);
          }
        } else if (block.startsWith('hw_')) {
          const hwId = block.split('_')[1];
          const studentId = block.split('_')[2];
          const delRes = await deleteHomeworkAssignmentAction({
            homeworkId: hwId,
            studentId,
            clientTenantId: localStorage.getItem('logica_tenant_id') || undefined,
          });
          if (!delRes.success) throw new Error(delRes.message || '과제 삭제 실패');
        }
      }
      toast.success("🗑️ 선택 항목이 삭제되었습니다.");
      setGlobalSelectedBlocks([]);
      fetchGlobalListForTab(activeTab, allStudentsList);
      
      fetchStatsForTab(allStudentsList, affectedStudentIds);
    } catch(e: any) {
       console.error(e);
       toast.error("삭제 중 오류가 발생했습니다.");
       setIsLoading(false);
    }
  };

  const handleBulkCompleteStudent = async () => {
    if (selectedBlocks.length === 0) return;
    if (!confirm(`선택한 ${selectedBlocks.length}개의 항목을 강제로 '채점완료' 처리하시겠습니까?`)) return;
    setIsLoading(true);
    try {
      for (const block of selectedBlocks) {
        if (block.startsWith('raw_inc_')) {
          const month = block.replace('raw_inc_', '');
          await resolveRawIncMonth(month, currentView.studentId);
        } else if (block.startsWith('archive_')) {
          continue;
        } else if (block.startsWith('exam_') || block.startsWith('quarterly_') || block.startsWith('print_') || block.startsWith('similar_') || block.startsWith('overdue_') || block.startsWith('hw_exam_')) {
          const assignId = block.split('_').pop();
          if (!assignId || isNaN(Number(assignId))) continue;
          const { error } = await supabase.from('exam_assignment').update({ status: '채점완료' }).eq('assignment_id', Number(assignId));
          if (error) throw error;
        } else if (block.startsWith('hw_')) {
          const hwId = Number(block.split('_')[1]);
          const fcRes = await forceCompleteHomeworkBatchAction({
            items: [{ homeworkId: hwId, studentId: currentView.studentId }],
            clientTenantId: localStorage.getItem('logica_tenant_id') || undefined,
          });
          if (!fcRes.success) throw new Error(fcRes.message || '과제 완료 처리 실패');
        }
      }
      toast.success("✅ 선택 항목이 일괄 완료처리 되었습니다.");
      setSelectedBlocks([]);
      fetchStudentTimeline(currentView.studentId, currentView.classId, allStudentsList);
      
      fetchStatsForTab(allStudentsList, [currentView.studentId]);
    } catch(e: any) {
       console.error(e);
       toast.error("처리 중 오류가 발생했습니다.");
       setIsLoading(false);
    }
  };

  const handleBulkDeleteStudent = async () => {
    if (selectedBlocks.length === 0) return;
    if (!confirm(`선택한 ${selectedBlocks.length}개의 항목을 완전히 삭제하시겠습니까?\n(주의: 교재 과제의 경우 반 전체 기록이 함께 삭제됩니다.)`)) return;
    setIsLoading(true);
    try {
      for (const block of selectedBlocks) {
        // 🔥 원본 오답 & 해결된 오답 덩어리 영구 파기 로직
        if (block.startsWith('raw_inc_') || block.startsWith('archive_')) {
          const isArchive = block.startsWith('archive_');
          let month = '';
          if (isArchive) month = block.replace('archive_', '');
          else month = block.replace('raw_inc_', '');

          if (month !== 'Unknown') {
            const [y, m] = month.split('-').map(Number);
            const start = `${month}-01T00:00:00.000+09:00`;
            const nextD = new Date(y, m, 1);
            const end = `${nextD.getFullYear()}-${String(nextD.getMonth()+1).padStart(2,'0')}-01T00:00:00.000+09:00`;

            if (isArchive) {
              await supabase.from('student_incorrect_record').delete().eq('student_id', currentView.studentId).not('resolved_at', 'is', null).gte('resolved_at', start).lt('resolved_at', end);
            } else {
              await supabase.from('student_incorrect_record').delete().eq('student_id', currentView.studentId).is('resolved_at', null).gte('created_at', start).lt('created_at', end);
            }
          }
        }
        else if (block.startsWith('exam_') || block.startsWith('quarterly_') || block.startsWith('hw_exam_')) {
          const assignId = block.split('_').pop();
          await supabase.from('student_answer').delete().eq('exam_assignment_id', assignId);
          await supabase.from('exam_assignment').delete().eq('assignment_id', assignId);
        } else if (block.startsWith('print_') || block.startsWith('similar_') || block.startsWith('overdue_')) {
          const assignId = block.split('_')[1];
          const {data} = await supabase.from('exam_assignment').select('exam_id').eq('assignment_id', assignId).single();
          if(data) {
             await supabase.from('student_answer').delete().eq('exam_assignment_id', assignId);
             await supabase.from('exam_assignment').delete().eq('assignment_id', assignId);
             await supabase.from('exam_item').delete().eq('exam_id', data.exam_id);
             await supabase.from('exam_master').delete().eq('exam_id', data.exam_id);
          }
        } else if (block.startsWith('hw_')) {
          const hwId = block.split('_')[1];
          const delRes = await deleteHomeworkAssignmentAction({
            homeworkId: hwId,
            studentId: currentView.studentId,
            clientTenantId: localStorage.getItem('logica_tenant_id') || undefined,
          });
          if (!delRes.success) throw new Error(delRes.message || '과제 삭제 실패');
        }
      }
      toast.success("🗑️ 선택 항목이 삭제되었습니다.");
      setSelectedBlocks([]);
      fetchStudentTimeline(currentView.studentId, currentView.classId, allStudentsList);
      
      fetchStatsForTab(allStudentsList, [currentView.studentId]);
    } catch(e: any) {
       console.error(e);
       toast.error("삭제 중 오류가 발생했습니다.");
       setIsLoading(false);
    }
  };

  // 🌟 월별 누적 원본 오답(raw_inc, 예: id="2026-11")을 강제 완료 처리할 때
  // exam_assignment.assignment_id(integer)에 "2026-11"이 전달되어 22P02 에러가 발생하는 것을 방지하고,
  // 해당 월의 미해결 student_incorrect_record를 해결됨(RO, resolved_at)으로 일괄 전환합니다.
  const resolveRawIncMonth = async (month: string, studentId: string) => {
    if (!month || !studentId) return;
    const nowIso = new Date().toISOString();
    if (month === 'Unknown') {
      const { error } = await supabase
        .from('student_incorrect_record')
        .update({ status: 'RO', resolved_at: nowIso })
        .eq('student_id', studentId)
        .is('resolved_at', null)
        .is('created_at', null);
      if (error) throw error;
      return;
    }
    const [y, m] = String(month).split('-').map(Number);
    if (!y || !m) return;
    const start = `${month}-01T00:00:00.000+09:00`;
    const nextD = new Date(y, m, 1);
    const end = `${nextD.getFullYear()}-${String(nextD.getMonth() + 1).padStart(2, '0')}-01T00:00:00.000+09:00`;
    const { error } = await supabase
      .from('student_incorrect_record')
      .update({ status: 'RO', resolved_at: nowIso })
      .eq('student_id', studentId)
      .is('resolved_at', null)
      .gte('created_at', start)
      .lt('created_at', end);
    if (error) throw error;
  };

  const handleForceComplete = async (e: React.MouseEvent, type: string, id: string, targetStudentId: string) => {
    e.stopPropagation();
    if (type === 'archive') return;
    const isRawMonth = type === 'raw_inc' || /^\d{4}-\d{2}$/.test(String(id || '')) || id === 'Unknown';
    if (!confirm(isRawMonth ? "이 달의 누적 미해결 오답을 모두 '해결됨(완료)' 처리하시겠습니까?" : "이 항목을 강제로 '채점완료' 처리하시겠습니까?")) return;
    
    try {
      if (isRawMonth) {
        await resolveRawIncMonth(String(id), targetStudentId);
      } else if (type === 'exam' || type === 'quarterly' || type === 'print' || type === 'similar' || type === 'overdue' || type === 'hw_exam') {
        if (!id || isNaN(Number(id))) {
          throw new Error(`유효하지 않은 시험 배정 ID입니다: ${id}`);
        }
        const { error } = await supabase.from('exam_assignment').update({ status: '채점완료' }).eq('assignment_id', Number(id));
        if (error) throw error;
      } else if (type === 'hw') {
        const fcRes = await forceCompleteHomeworkBatchAction({
          items: [{ homeworkId: Number(id), studentId: targetStudentId }],
          clientTenantId: localStorage.getItem('logica_tenant_id') || undefined,
        });
        if (!fcRes.success) throw new Error(fcRes.message || '과제 완료 처리 실패');
      }
      
      toast.success("✅ 채점 완료 처리되었습니다.");
      if (currentView.type === 'STUDENT') fetchStudentTimeline(currentView.studentId, currentView.classId, allStudentsList);
      else fetchGlobalListForTab(activeTab, allStudentsList);
      
      fetchStatsForTab(allStudentsList, [targetStudentId]);
    } catch (err: any) {
      console.error(err);
      toast.error("완료 처리 중 오류가 발생했습니다.");
    }
  };

  const handleDeleteExam = async (assignmentId: string, studentId: string) => {
    if (!confirm("해당 출제를 완전히 취소 및 삭제하시겠습니까?")) return;
    try {
      const { data: asgRow } = await supabase.from('exam_assignment').select('exam_id').eq('assignment_id', assignmentId).maybeSingle();
      await supabase.from('student_answer').delete().eq('exam_assignment_id', assignmentId);
      await supabase.from('exam_assignment').delete().eq('assignment_id', assignmentId);
      if (asgRow?.exam_id) {
        triggerRealtimeQuestionCalibration({ examIds: [asgRow.exam_id], studentIds: [studentId] });
      }
      
      toast.success("🗑️ 삭제되었습니다.");
      if (currentView.type === 'STUDENT') fetchStudentTimeline(studentId, currentView.classId, allStudentsList);
      else fetchGlobalListForTab(activeTab, allStudentsList);
      
      fetchStatsForTab(allStudentsList, [studentId]); 
    } catch (e) { toast.error("삭제 실패"); }
  };

  const handleEditHomeworkTitle = async (hwId: string, oldTitle: string) => {
    const newTitle = window.prompt("수정할 과제 제목을 입력하세요:", oldTitle);
    if (!newTitle || newTitle.trim() === '' || newTitle === oldTitle) return;
    try {
      const renRes = await renameHomeworkAssignmentAction({
        homeworkId: hwId,
        newTitle: newTitle.trim(),
        clientTenantId: localStorage.getItem('logica_tenant_id') || undefined,
      });
      if (!renRes.success) throw new Error(renRes.message || "수정 실패");
      toast.success("제목이 수정되었습니다.");
      if (currentView.type === 'STUDENT') fetchStudentTimeline(currentView.studentId, currentView.classId, allStudentsList);
      else fetchGlobalListForTab('HOMEWORK', allStudentsList);
    } catch (e) { toast.error("수정 실패"); }
  };

  const handleDeleteHomework = async (hwId: string, studentId: string) => {
    if (!confirm("이 교재 과제를 완전히 삭제하시겠습니까?\n(주의: 반 전체에 부여된 과제인 경우 모든 학생의 기록이 함께 삭제됩니다.)")) return;
    try {
      const delRes = await deleteHomeworkAssignmentAction({
        homeworkId: hwId,
        deleteAllStudents: true,
        clientTenantId: localStorage.getItem('logica_tenant_id') || undefined,
      });
      if (!delRes.success) throw new Error(delRes.message || "삭제 실패");
      
      toast.success("🗑️ 삭제되었습니다.");
      if (currentView.type === 'STUDENT') fetchStudentTimeline(studentId, currentView.classId, allStudentsList);
      else fetchGlobalListForTab('HOMEWORK', allStudentsList);
      
      fetchStatsForTab(allStudentsList, [studentId]); 
    } catch (e) { toast.error("삭제 실패"); }
  };

  const handleDeletePrint = async (assignmentId: string, examId: string, studentId: string) => {
    if (!confirm("해당 프린트를 완전히 삭제하시겠습니까?")) return;
    try {
      await supabase.from('student_answer').delete().eq('exam_assignment_id', assignmentId);
      await supabase.from('exam_assignment').delete().eq('assignment_id', assignmentId);
      await supabase.from('exam_item').delete().eq('exam_id', examId);
      await supabase.from('exam_master').delete().eq('exam_id', examId);
      
      toast.success("🗑️ 프린트가 삭제되었습니다.");
      if (currentView.type === 'STUDENT') fetchStudentTimeline(currentView.studentId, currentView.classId, allStudentsList);
      else {
        if (activeTab === 'INCORRECT' || activeTab === 'SIMILAR' || activeTab === 'OVERDUE') fetchGlobalListForTab(activeTab, allStudentsList);
      }
      
      fetchStatsForTab(allStudentsList, [studentId]); 
    } catch (e) { toast.error("삭제 실패"); }
  };

  // 🌟 [신규] 원본 오답 덩어리 전용 개별 삭제 (휴지통 버튼용)
  const handleDeleteRawIncArchive = async (month: string, studentId: string, isArchive: boolean) => {
    if (!confirm(`이 달의 ${isArchive ? '해결된' : '미해결'} 오답 기록 전체를 완전히 파기하시겠습니까?\n(이 작업은 되돌릴 수 없습니다.)`)) return;
    setIsLoading(true);
    try {
      if (month !== 'Unknown') {
        const [y, m] = month.split('-').map(Number);
        const start = `${month}-01T00:00:00.000+09:00`;
        const nextD = new Date(y, m, 1);
        const end = `${nextD.getFullYear()}-${String(nextD.getMonth()+1).padStart(2,'0')}-01T00:00:00.000+09:00`;

        if (isArchive) {
          await supabase.from('student_incorrect_record').delete().eq('student_id', studentId).not('resolved_at', 'is', null).gte('resolved_at', start).lt('resolved_at', end);
        } else {
          await supabase.from('student_incorrect_record').delete().eq('student_id', studentId).is('resolved_at', null).gte('created_at', start).lt('created_at', end);
        }
      }
      toast.success("🗑️ 오답 기록이 완전히 삭제되었습니다.");
      if (currentView.type === 'STUDENT') fetchStudentTimeline(studentId, currentView.classId, allStudentsList);
      else fetchGlobalListForTab(activeTab, allStudentsList);
    } catch (e) {
      console.error(e);
      toast.error("삭제 실패");
    } finally {
      setIsLoading(false);
    }
  };

  const handlePrintItem = async (e: React.MouseEvent, type: string, masterId: any, targetQuestions?: any[], title?: string, subTitle?: string) => {
    e.stopPropagation();
    
    let qIds: any[] = [];
    if (targetQuestions) {
        if (typeof targetQuestions === 'string') {
            try { qIds = JSON.parse(targetQuestions); } catch(err){}
        } else if (Array.isArray(targetQuestions)) {
            qIds = targetQuestions;
        }
    }

    if (type === 'raw_inc' || type === 'archive') {
      if (qIds.length === 0) { toast.warning('확인할 문항이 없습니다.'); return; }
      purgeOldSession();
      const finalQIds = qIds.map(String).filter(Boolean);
      sessionStorage.setItem('examQuestions', JSON.stringify(finalQIds));
      sessionStorage.setItem('examTitle', title || '오답 리스트');
      sessionStorage.setItem('examType', '오답프린트');
      window.open('/exam/viewer', '_blank');
      return;
    }
    
    if (type === 'hw') {
      if (qIds.length === 0) { toast.warning('출력할 문항이 없습니다.'); return; }
      try {
        setIsLoading(true);
        const numericIds = qIds.filter(id => !isNaN(Number(id))).map(Number);
        const stringIds = qIds.filter(id => isNaN(Number(id))).map(String);

        let mappedQIds: string[] = [...stringIds];

        if (numericIds.length > 0) {
            const { data: tqData, error } = await supabase.from('textbook_question').select('tq_id, question_id').in('tq_id', numericIds);
            if (error) throw error;
            const tqMap = new Map();
            tqData?.forEach(item => { if (item.question_id) tqMap.set(item.tq_id, item.question_id); });
            numericIds.forEach(id => {
                if (tqMap.get(id)) mappedQIds.push(String(tqMap.get(id)));
            });
        }

        const finalQIds = Array.from(new Set(mappedQIds)).filter(Boolean);

        if (finalQIds.length === 0) { 
            toast.error('해당 과제에 DB 이미지가 연결된 문항이 없어 뷰어를 열 수 없습니다.'); 
            return; 
        }

        purgeOldSession();
        sessionStorage.setItem('examQuestions', JSON.stringify(finalQIds));
        sessionStorage.setItem('examTitle', title || '교재 과제');
        sessionStorage.setItem('examSubTitle', subTitle || '과제 프린트');
        sessionStorage.setItem('examType', '과제프린트');
        
        window.open('/exam/viewer', '_blank');
      } catch (err: any) {
        console.error(err);
        toast.error('프린트 문항 정보를 불러오는 중 오류가 발생했습니다.');
      } finally { setIsLoading(false); }
      
    } else {
      if (!masterId) { toast.error('시험지 정보를 찾을 수 없습니다.'); return; }
      purgeOldSession();
      window.open(`/exam/viewer?exam_id=${masterId}`, '_blank');
    }
  };

  const handleBulkPrintAction = async (printItems: { printType: string, masterId: any, targetQuestions: any, title: string, subTitle: string }[]) => {
    if (printItems.length === 0) return;
    
    setIsLoading(true);
    try {
      const bulkData = [];
      
      for (const item of printItems) {
        let qIds: any[] = [];
        if (item.targetQuestions) {
            if (typeof item.targetQuestions === 'string') {
                try { qIds = JSON.parse(item.targetQuestions); } catch(err){}
            } else if (Array.isArray(item.targetQuestions)) {
                qIds = item.targetQuestions;
            }
        }
        
        if (item.printType === 'hw') {
          if (qIds.length === 0) continue;

          const numericIds = qIds.filter(id => !isNaN(Number(id))).map(Number);
          const stringIds = qIds.filter(id => isNaN(Number(id))).map(String);
          let mappedQIds: string[] = [...stringIds];

          if (numericIds.length > 0) {
              const { data: tqData, error } = await supabase.from('textbook_question').select('tq_id, question_id').in('tq_id', numericIds);
              if (error) throw error;
              const tqMap = new Map();
              tqData?.forEach(i => { if (i.question_id) tqMap.set(i.tq_id, i.question_id); });
              numericIds.forEach(id => {
                  if (tqMap.get(id)) mappedQIds.push(String(tqMap.get(id)));
              });
          }
          
          const finalQIds = Array.from(new Set(mappedQIds)).filter(Boolean);
          
          if (finalQIds.length > 0) {
            bulkData.push({
              type: 'hw',
              examQuestions: finalQIds,
              examTitle: item.title || '교재 과제',
              examSubTitle: item.subTitle || '과제 프린트',
              examType: '과제프린트'
            });
          }
        } else {
          if (!item.masterId) continue;
          bulkData.push({
            type: 'exam',
            exam_id: item.masterId,
            examTitle: item.title,
            examSubTitle: item.subTitle || ''
          });
        }
      }
      
      if (bulkData.length === 0) {
        toast.warning("출력할 수 있는 유효한 문항이 없습니다.");
        return;
      }
      
      purgeOldSession();
      sessionStorage.setItem('bulkPrintData', JSON.stringify(bulkData));
      window.open('/exam/viewer?source=bulk', '_blank');
      
    } catch (err: any) {
      console.error(err);
      toast.error('출력 데이터를 구성하는 중 오류가 발생했습니다.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleEditHomeworkToStep2 = async (e: React.MouseEvent, type: string, hwId: any, targetQuestions?: any[], title?: string, subTitle?: string, studentName?: string, studentId?: string, classId?: string) => {
    e.stopPropagation();
    
    let parsedQIds: any[] = [];
    if (targetQuestions) {
        if (typeof targetQuestions === 'string') {
            try { parsedQIds = JSON.parse(targetQuestions); } catch(err){}
        } else if (Array.isArray(targetQuestions)) {
            parsedQIds = targetQuestions;
        }
    }

    if (!parsedQIds || parsedQIds.length === 0) { toast.warning('수정할 문항이 없습니다.'); return; }

    try {
      setIsLoading(true);

      const numericIds = parsedQIds.filter(id => !isNaN(Number(id))).map(Number);
      const stringIds = parsedQIds.filter(id => isNaN(Number(id))).map(String);

      let mappedQIds: string[] = [...stringIds]; 

      if (numericIds.length > 0) {
          const { data: tqData, error } = await supabase.from('textbook_question').select('tq_id, question_id').in('tq_id', numericIds);
          if (error) throw error;
          const tqMap = new Map();
          tqData?.forEach(item => { if (item.question_id) tqMap.set(item.tq_id, item.question_id); });
          
          numericIds.forEach(id => {
              if (tqMap.get(id)) mappedQIds.push(String(tqMap.get(id)));
          });
      }

      const qIds = Array.from(new Set(mappedQIds)).filter(Boolean);

      if (qIds.length === 0) { 
          toast.warning('DB에 연결된 본교재 문항이 없습니다.\n빈 화면 우측 검색 패널을 통해 문제를 직접 추가해주세요.', { autoClose: 5000 }); 
      } else if (qIds.length < parsedQIds.length) {
          toast.info(`본교재 문항 중 DB에 없는 ${parsedQIds.length - qIds.length}개는 화면에서 제외되었습니다.`, { autoClose: 4000 });
      }

      const safeStudentName = studentName && studentName !== '알수없음' ? `[${studentName}] ` : '';
      const finalTitle = `${safeStudentName}${title || '과제 문항 수정'}`;

      purgeOldSession();

      sessionStorage.setItem('restoreExamQuestions', '1');
      sessionStorage.setItem('examQuestions', JSON.stringify(qIds));
      sessionStorage.setItem('examTitle', finalTitle);
      sessionStorage.setItem('examSubTitle', subTitle || '교재 과제'); 
      sessionStorage.setItem('examType', '과제프린트');

      sessionStorage.setItem('editOriginalType', 'hw');
      sessionStorage.setItem('editOriginalId', String(hwId));
      sessionStorage.setItem('editStudentId', String(studentId));
      sessionStorage.setItem('editClassId', String(classId));

      window.location.href = '/exam/step2';

    } catch (err: any) {
      console.error(err);
      toast.error('문항 정보를 불러오는 중 오류가 발생했습니다.');
    } finally { setIsLoading(false); }
  };

  const handleEditExamToStep2 = async (e: React.MouseEvent, assignId: any, masterId: any, title: string, subTitle: string, studentName: string, studentId: string, classId: string, examType: string) => {
    e.stopPropagation();
    if (!masterId || !assignId) return toast.error('시험지 정보를 찾을 수 없습니다.');
    
    try {
      setIsLoading(true);
      const { data: items, error } = await supabase.from('exam_item').select('exam_item_id, question_id, sort_order').eq('exam_id', masterId).order('sort_order');
      if (error) throw error;
      
      const { uniqueItems, hadDuplicates } = dedupeExamItems(items || []);
      if (hadDuplicates) {
        void sanitizeExamItemsAction(String(masterId));
      }
      const qIds = uniqueItems.map(i => normalizeExamQuestionId(i.question_id)).filter(Boolean);
      if (qIds.length === 0) return toast.error('연결된 문제 데이터를 찾을 수 없습니다.');

      const safeStudentName = studentName && studentName !== '알수없음' ? `[${studentName}] ` : '';
      const finalTitle = title.startsWith('[') ? title : `${safeStudentName}${title || '문제지 수정'}`;

      const { data: masterData } = await supabase.from('exam_master').select('layout_settings').eq('exam_id', masterId).single();

      purgeOldSession();

      sessionStorage.setItem('restoreExamQuestions', '1');
      sessionStorage.setItem('examQuestions', JSON.stringify(qIds));
      sessionStorage.setItem('examTitle', finalTitle);
      sessionStorage.setItem('examSubTitle', subTitle || '');
      sessionStorage.setItem('examType', examType || '오답프린트');
      
      if (masterData?.layout_settings?.userMergedTextQuestions) {
         sessionStorage.setItem('examUserMergedTextQuestions', JSON.stringify(masterData.layout_settings.userMergedTextQuestions));
      }
      if (masterData?.layout_settings?.hiddenImageQuestions) {
         sessionStorage.setItem('examHiddenImageQuestions', JSON.stringify(masterData.layout_settings.hiddenImageQuestions));
      }

      sessionStorage.setItem('editOriginalType', 'exam');
      sessionStorage.setItem('editOriginalId', String(assignId));
      sessionStorage.setItem('editMasterId', String(masterId));
      sessionStorage.setItem('editStudentId', String(studentId));
      sessionStorage.setItem('editClassId', String(classId));

      window.location.href = '/exam/step2';
    } catch (err: any) {
      console.error(err);
      toast.error('문항 정보를 불러오는 중 오류가 발생했습니다.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleEditRawIncorrectToStep2 = async (e: React.MouseEvent, targetQuestions: any[], title: string, studentName: string, studentId: string, classId: string) => {
    e.stopPropagation();
    
    let parsedQIds: any[] = [];
    if (targetQuestions) {
        if (typeof targetQuestions === 'string') {
            try { parsedQIds = JSON.parse(targetQuestions); } catch(err){}
        } else if (Array.isArray(targetQuestions)) {
            parsedQIds = targetQuestions;
        }
    }

    if (parsedQIds.length === 0) { toast.warning('수정할 문항이 없습니다.'); return; }

    const safeStudentName = studentName && studentName !== '알수없음' ? `[${studentName}] ` : '';
    const finalTitle = title.startsWith('[') ? title : `${safeStudentName}${title}`;

    purgeOldSession();

    sessionStorage.setItem('restoreExamQuestions', '1');
    sessionStorage.setItem('examQuestions', JSON.stringify(parsedQIds.map(String)));
    sessionStorage.setItem('examTitle', finalTitle);
    sessionStorage.setItem('examSubTitle', '월별 누적 오답 복습'); 
    sessionStorage.setItem('examType', '오답유사');
    sessionStorage.setItem('clinicTargetStudentId', String(studentId));
    sessionStorage.setItem('clinicTargetClassId', String(classId));
    sessionStorage.setItem('isClinicMode', 'true');

    window.location.href = '/exam/step2?source=clinic_incorrect';
  };

  const handleGenerateIncorrectPrint = async () => {};

  const parseStudentPortalBlock = (block: string, studentId: string): { kind: "exam" | "hw"; id: number; studentId: string } | null => {
    if (!block || !studentId || block.startsWith("raw_inc_") || block.startsWith("archive_")) return null;
    if (block.startsWith("hw_exam_")) {
      const id = Number(block.replace("hw_exam_", ""));
      return Number.isFinite(id) && id > 0 ? { kind: "exam", id, studentId } : null;
    }
    if (block.startsWith("hw_")) {
      const id = Number(block.replace("hw_", ""));
      return Number.isFinite(id) && id > 0 ? { kind: "hw", id, studentId } : null;
    }
    const rawId = Number(block.split("_").pop());
    return Number.isFinite(rawId) && rawId > 0 ? { kind: "exam", id: rawId, studentId } : null;
  };

  const parseGlobalPortalBlock = (block: string): { kind: "exam" | "hw"; id: number; studentId: string } | null => {
    if (!block || block.startsWith("raw_inc_") || block.startsWith("archive_")) return null;
    const parts = block.split("_");
    if (block.startsWith("hw_exam_")) {
      const id = Number(parts[2]);
      const studentId = parts.slice(3).join("_");
      return Number.isFinite(id) && id > 0 && studentId ? { kind: "exam", id, studentId } : null;
    }
    if (block.startsWith("hw_")) {
      const id = Number(parts[1]);
      const studentId = parts.slice(2).join("_");
      return Number.isFinite(id) && id > 0 && studentId ? { kind: "hw", id, studentId } : null;
    }
    const id = Number(parts[1]);
    const studentId = parts.slice(2).join("_");
    return Number.isFinite(id) && id > 0 && studentId ? { kind: "exam", id, studentId } : null;
  };

  const handleToggleHoldItem = async (
    e: React.MouseEvent,
    type: string,
    id: string | number,
    targetStudentId: string,
    currentStatus: string
  ) => {
    e.stopPropagation();
    if (type === "raw_inc" || type === "archive") return;
    const numericId = Number(id);
    if (!Number.isFinite(numericId) || numericId <= 0 || !targetStudentId) return;

    const isCurrentlyHeld = currentStatus === "보류";
    try {
      const res = await updateLearningPortalExposureAction({
        mode: isCurrentlyHeld ? "RESUME" : "HOLD",
        items: [{ kind: type === "hw" ? "hw" : "exam", id: numericId, studentId: targetStudentId }],
        clientTenantId: localStorage.getItem("logica_tenant_id") || undefined,
      });
      if (!res.success) {
        toast.error(res.message || "상태 변경 중 오류가 발생했습니다.");
        return;
      }
      if (isCurrentlyHeld) {
        if (res.alreadyAllSolvedCount > 0 && res.updatedCount === 0) {
          toast.info("✅ 모든 문항이 이미 해결되어 완료 상태로 동기화되었습니다.");
        } else {
          toast.success(
            `▶️ 학생 태블릿 포털에 다시 노출되었습니다.${res.lastRestoredStatus ? ` (${res.lastRestoredStatus})` : ""}`
          );
        }
      } else {
        toast.success("⏸️ 학생 대시보드·태블릿 포털에서 숨김(보류) 처리되었습니다.");
      }

      if (currentView.type === "STUDENT") fetchStudentTimeline(currentView.studentId, currentView.classId, allStudentsList);
      else fetchGlobalListForTab(activeTab, allStudentsList);
      fetchStatsForTab(allStudentsList, [targetStudentId]);
    } catch (err: any) {
      console.error(err);
      toast.error("보류 상태 변경 중 오류가 발생했습니다.");
    }
  };

  const handleUncompleteItem = async (
    e: React.MouseEvent,
    type: string,
    id: string | number,
    targetStudentId: string,
    awaitingReview?: boolean
  ) => {
    e.stopPropagation();
    if (type === "raw_inc" || type === "archive") return;
    const numericId = Number(id);
    if (!Number.isFinite(numericId) || numericId <= 0 || !targetStudentId) return;

    // 시간제 평가의 '제출완료' = 관제탑 채점 검수를 받지 못한 채점대기 상태 (학생 태블릿은 '채점 결과 확인 중'에서 대기)
    // (오답프린트·과제의 '제출완료'는 진짜 완료이므로 호출부에서 시험 종류까지 판별한 값을 전달)
    const isAwaitingReview = Boolean(awaitingReview) && type !== "hw";
    const confirmMsg = isAwaitingReview
      ? "관제탑에서 검수하지 못한 채점을 여기서 확인 처리하시겠습니까?\n\n• 오답이 있으면 → 학생 태블릿이 '오답 고치기' 화면으로 넘어갑니다.\n• 100점(오답 없음)이면 → 바로 '최종완료' 처리됩니다.\n\n(정답 인정 등 문항별 검수가 필요하면 취소하고 관제탑의 '채점 검수 대기' 목록을 이용하세요.)"
      : "완료 처리를 취소하고 학생 태블릿 포털에 다시 노출하시겠습니까?\n(기존 채점 답안이 남아 있으면 '오답 고치기/진행중' 상태로 자동 복원됩니다.)";
    if (!confirm(confirmMsg)) {
      return;
    }

    try {
      const res = await updateLearningPortalExposureAction({
        mode: "RESUME",
        items: [{ kind: type === "hw" ? "hw" : "exam", id: numericId, studentId: targetStudentId }],
        clientTenantId: localStorage.getItem("logica_tenant_id") || undefined,
      });
      if (!res.success) {
        toast.error(res.message || "완료 취소 중 오류가 발생했습니다.");
        return;
      }
      if (res.alreadyAllSolvedCount > 0 && res.updatedCount === 0) {
        toast.info("ℹ️ 이미 전 문항이 정답(O/RO/TO) 또는 선생님과 고침(TC)으로 완료된 학습지입니다.");
      } else if (isAwaitingReview) {
        void broadcastLearningGradingConfirmed({
          studentId: targetStudentId,
          assignmentId: numericId,
          finalStatus: res.lastRestoredStatus || "채점확정",
        });
        toast.success(
          res.lastRestoredStatus === "최종완료"
            ? "✅ 채점 확인 완료: 오답이 없어 [최종완료] 처리되었습니다. 학생 태블릿이 곧 다음 단계로 넘어갑니다."
            : `✅ 채점 확인 완료: [${res.lastRestoredStatus || "채점확정"}] 상태로 학생 태블릿에서 오답 고치기가 열립니다.`
        );
      } else {
        toast.success(
          `↩️ 완료가 취소되어 [${res.lastRestoredStatus || "진행중"}] 상태로 학생 태블릿 포털에 다시 노출됩니다.`
        );
      }

      if (currentView.type === "STUDENT") fetchStudentTimeline(currentView.studentId, currentView.classId, allStudentsList);
      else fetchGlobalListForTab(activeTab, allStudentsList);
      fetchStatsForTab(allStudentsList, [targetStudentId]);
    } catch (err: any) {
      console.error(err);
      toast.error("완료 취소 처리 중 오류가 발생했습니다.");
    }
  };

  const handleBulkHoldStudent = async () => {
    if (selectedBlocks.length === 0 || currentView.type !== "STUDENT") return;
    const items = selectedBlocks
      .map(b => parseStudentPortalBlock(b, currentView.studentId))
      .filter((it): it is { kind: "exam" | "hw"; id: number; studentId: string } => Boolean(it));

    if (items.length === 0) {
      toast.warning("보류 처리할 수 있는 시험지·프린트·과제 항목을 선택해주세요.");
      return;
    }
    if (
      !confirm(
        `선택한 ${items.length}개의 항목을 '보류(학생 대시보드·태블릿 포털 숨김)' 처리하시겠습니까?\n(완료로 거짓 기록되지 않으며 언제든 [▶️ 포털노출]로 다시 꺼낼 수 있습니다.)`
      )
    ) {
      return;
    }

    setIsLoading(true);
    try {
      const res = await updateLearningPortalExposureAction({
        mode: "HOLD",
        items,
        clientTenantId: localStorage.getItem("logica_tenant_id") || undefined,
      });
      if (!res.success) throw new Error(res.message || "일괄 보류 실패");
      toast.success(`⏸️ 선택한 ${items.length}개 항목이 보류(포털 숨김) 처리되었습니다.`);
      setSelectedBlocks([]);
      fetchStudentTimeline(currentView.studentId, currentView.classId, allStudentsList);
      fetchStatsForTab(allStudentsList, [currentView.studentId]);
    } catch (err: any) {
      console.error(err);
      toast.error(err.message || "일괄 보류 처리 중 오류가 발생했습니다.");
      setIsLoading(false);
    }
  };

  const handleBulkHoldGlobal = async () => {
    if (globalSelectedBlocks.length === 0) return;
    const items = globalSelectedBlocks
      .map(b => parseGlobalPortalBlock(b))
      .filter((it): it is { kind: "exam" | "hw"; id: number; studentId: string } => Boolean(it));

    if (items.length === 0) {
      toast.warning("보류 처리할 수 있는 시험지·프린트·과제 항목을 선택해주세요.");
      return;
    }
    if (
      !confirm(
        `선택한 ${items.length}개의 항목을 '보류(학생 대시보드·태블릿 포털 숨김)' 처리하시겠습니까?\n(완료로 거짓 기록되지 않으며 언제든 [▶️ 포털노출]로 다시 꺼낼 수 있습니다.)`
      )
    ) {
      return;
    }

    setIsLoading(true);
    try {
      const affectedStudentIds = Array.from(new Set(items.map(i => i.studentId)));
      const res = await updateLearningPortalExposureAction({
        mode: "HOLD",
        items,
        clientTenantId: localStorage.getItem("logica_tenant_id") || undefined,
      });
      if (!res.success) throw new Error(res.message || "일괄 보류 실패");
      toast.success(`⏸️ 선택한 ${items.length}개 항목이 보류(포털 숨김) 처리되었습니다.`);
      setGlobalSelectedBlocks([]);
      fetchGlobalListForTab(activeTab, allStudentsList);
      fetchStatsForTab(allStudentsList, affectedStudentIds);
    } catch (err: any) {
      console.error(err);
      toast.error(err.message || "일괄 보류 처리 중 오류가 발생했습니다.");
      setIsLoading(false);
    }
  };

  const handleHoldAllExceptLatestStudent = async (candidateItems: any[]) => {
    if (currentView.type !== "STUDENT") return;
    const activePending = (candidateItems || [])
      .filter(
        it =>
          it &&
          !["raw_inc", "archive"].includes(it.type) &&
          !it.isCompleted &&
          !["채점완료", "제출완료", "완료", "최종완료", "보류"].includes(String(it.status || ""))
      )
      .sort(
        (a, b) =>
          new Date(b.created_at || b.date || 0).getTime() -
          new Date(a.created_at || a.date || 0).getTime()
      );

    if (activePending.length <= 1) {
      toast.info("현재 노출 중인 미완료 학습지가 1건 이하이므로 보류할 이전 항목이 없습니다.");
      return;
    }

    const latestItem = activePending[0];
    const olderItems = activePending.slice(1);
    const latestTitle = String(latestItem.title || "제목 없음").replace(/^\[시스템\]\s*/, "");

    if (
      !confirm(
        `가장 최근 항목 1건만 학생 태블릿에 남기고, 이전 미완료 ${olderItems.length}건을 일괄 보류(숨김) 처리하시겠습니까?\n\n• 태블릿 유지(최신 1건): ${latestTitle}\n• 보류할 이전 항목: ${olderItems.length}건\n\n(완료로 거짓 기록되지 않으며, 상단 [⏸️ 보류 항목]에서 언제든 다시 태블릿에 노출할 수 있습니다.)`
      )
    ) {
      return;
    }

    const items = olderItems
      .map(it => ({
        kind: (it.type === "hw" ? "hw" : "exam") as "exam" | "hw",
        id: Number(it.realId),
        studentId: currentView.studentId,
      }))
      .filter(it => Number.isFinite(it.id) && it.id > 0);

    if (items.length === 0) return;

    setIsLoading(true);
    try {
      const res = await updateLearningPortalExposureAction({
        mode: "HOLD",
        items,
        clientTenantId: localStorage.getItem("logica_tenant_id") || undefined,
      });
      if (!res.success) throw new Error(res.message || "최신 1건 외 일괄 보류 실패");
      toast.success(`⚡ 최신 1건 외 이전 ${items.length}건이 보류(태블릿 숨김) 처리되었습니다.`);
      setSelectedBlocks([]);
      fetchStudentTimeline(currentView.studentId, currentView.classId, allStudentsList);
      fetchStatsForTab(allStudentsList, [currentView.studentId]);
    } catch (err: any) {
      console.error(err);
      toast.error(err.message || "일괄 보류 처리 중 오류가 발생했습니다.");
      setIsLoading(false);
    }
  };

  return {
    handleForceComplete, handleToggleHoldItem, handleUncompleteItem,
    handleDeleteExam, handleEditHomeworkTitle,
    handleDeleteHomework, handleDeletePrint, handlePrintItem, handleEditHomeworkToStep2,
    handleEditExamToStep2, handleExtractCommonHomework,
    handleBulkCompleteGlobal, handleBulkHoldGlobal, handleBulkDeleteGlobal,
    handleBulkCompleteStudent, handleBulkHoldStudent, handleHoldAllExceptLatestStudent,
    handleBulkDeleteStudent, handleGenerateIncorrectPrint, handleBulkPrintAction,
    handleEditRawIncorrectToStep2, handleDeleteRawIncArchive // 🔥 반환 객체에 영구 삭제 포함
  };
}