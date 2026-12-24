// src/app/actions/clinicActions.ts
"use server";

import { createClient } from '@supabase/supabase-js';
import { EXAM_READ_ONLY_MESSAGE } from '@/lib/examOwnership';
import { isExamReadOnlyForCaller, isSuperAdminId } from '@/lib/examOwnershipServer';
import { filterNonConfidentialQids, isConfidentialExamText } from '@/lib/confidentialExamGuard';
import {
    getExamLineage,
    isWithinRecentMonths,
    mergeLineageIntoLayoutSettings,
    parseExamLayoutSettings,
    stripLineageFromLayoutSettings,
} from '@/lib/examLineage';

// RLS를 우회하여 강제로 처리하기 위해 Service Role Key 사용
const getAdminClient = () => {
    return createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!, 
        { auth: { persistSession: false, autoRefreshToken: false } }
    );
};

const ENDED_ENROLLMENT_STATUSES = ["수강종료", "종료", "퇴원", "취소"];
const isEndedEnrollment = (e: any): boolean => {
    if (!e) return true;
    if (ENDED_ENROLLMENT_STATUSES.includes(String(e.status || "").trim())) return true;
    if (e.end_date) return true;
    return false;
};

const getKSTDateString = () => new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().split('T')[0];

// 🌟 동일 시험지·학생 프린트에 대한 동시 저장/추가 경쟁 상태(Race Condition) 직렬화 락
const examWriteLocks = new Map<string, Promise<any>>();

async function withExamWriteLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = examWriteLocks.get(lockKey) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
        release = resolve;
    });
    const chained = prev.then(() => current, () => current);
    examWriteLocks.set(lockKey, chained);

    await prev.catch(() => {});
    try {
        return await fn();
    } finally {
        release();
        if (examWriteLocks.get(lockKey) === chained) {
            examWriteLocks.delete(lockKey);
        }
    }
}

function normalizeServerQuestionId(rawId: any): string {
    if (rawId === null || rawId === undefined) return "";
    return String(rawId).trim().replace(/_added_\d+$/, "");
}

/**
 * 특정 시험지(exam_id)의 exam_item 중복 question_id 행을 안전하게 제거하고,
 * sort_order 및 exam_master.total_questions를 실제 고유 문항 수와 정확히 동기화합니다.
 * (고유 문항은 절대 삭제하지 않으며, 동일 question_id가 2개 이상 복제된 경우에만 여분 행을 정리합니다.)
 */
async function dedupeAndSyncExamItems(
    supabaseAdmin: any,
    examId: string
): Promise<{ uniqueCount: number; removedCount: number }> {
    if (!examId) return { uniqueCount: 0, removedCount: 0 };

    const { data: rows, error } = await supabaseAdmin
        .from("exam_item")
        .select("exam_item_id, question_id, sort_order")
        .eq("exam_id", examId)
        .order("sort_order", { ascending: true })
        .order("exam_item_id", { ascending: true });

    if (error || !Array.isArray(rows) || rows.length === 0) {
        return { uniqueCount: 0, removedCount: 0 };
    }

    const seenQIds = new Set<string>();
    const keptRows: { exam_item_id: any; question_id: string; sort_order: any }[] = [];
    const duplicateIds: any[] = [];

    for (const row of rows) {
        const qKey = normalizeServerQuestionId(row.question_id);
        if (!qKey || qKey === "null" || qKey === "undefined") {
            if (row.exam_item_id != null) duplicateIds.push(row.exam_item_id);
            continue;
        }
        if (seenQIds.has(qKey)) {
            if (row.exam_item_id != null) duplicateIds.push(row.exam_item_id);
            continue;
        }
        seenQIds.add(qKey);
        keptRows.push({
            exam_item_id: row.exam_item_id,
            question_id: qKey,
            sort_order: row.sort_order,
        });
    }

    // 보호막: 유지할 고유 문항이 최소 1개 이상일 때만 중복 여분 행 제거
    if (keptRows.length === 0) {
        return { uniqueCount: 0, removedCount: 0 };
    }

    if (duplicateIds.length > 0) {
        for (let i = 0; i < duplicateIds.length; i += 150) {
            await supabaseAdmin
                .from("exam_item")
                .delete()
                .in("exam_item_id", duplicateIds.slice(i, i + 150));
        }

        // 중복 제거 후 sort_order를 1..N으로 빈틈없이 재정렬
        for (let idx = 0; idx < keptRows.length; idx++) {
            const expectedOrder = idx + 1;
            const item = keptRows[idx];
            if (Number(item.sort_order) !== expectedOrder && item.exam_item_id != null) {
                await supabaseAdmin
                    .from("exam_item")
                    .update({ sort_order: expectedOrder, question_id: item.question_id })
                    .eq("exam_item_id", item.exam_item_id);
            }
        }
    }

    const { data: masterRow } = await supabaseAdmin
        .from("exam_master")
        .select("total_questions")
        .eq("exam_id", examId)
        .maybeSingle();

    if (masterRow && Number(masterRow.total_questions) !== keptRows.length) {
        await supabaseAdmin
            .from("exam_master")
            .update({ total_questions: keptRows.length })
            .eq("exam_id", examId);
    }

    return { uniqueCount: keptRows.length, removedCount: duplicateIds.length };
}

export async function sanitizeExamItemsAction(examId: string) {
    if (!examId) return { success: false, uniqueCount: 0, removedCount: 0 };
    const supabaseAdmin = getAdminClient();
    return withExamWriteLock(`exam:${examId}`, async () => {
        try {
            const res = await dedupeAndSyncExamItems(supabaseAdmin, examId);
            return { success: true, ...res };
        } catch (err: any) {
            console.error("sanitizeExamItemsAction 오류:", err);
            return { success: false, uniqueCount: 0, removedCount: 0, error: err?.message };
        }
    });
}

// 🌟 공통 헬퍼: 유효한 instructor_id를 찾기 위한 폴백(대비책) 함수
async function getFallbackInstructorId(supabaseAdmin: any): Promise<string | null> {
    const { data } = await supabaseAdmin.from('class')
        .select('instructor_id')
        .not('instructor_id', 'is', null)
        .limit(1)
        .maybeSingle();
    if (data?.instructor_id) return data.instructor_id;

    const { data: inst } = await supabaseAdmin.from('instructor')
        .select('instructor_id')
        .limit(1)
        .maybeSingle();
    return inst?.instructor_id || null;
}

export async function processIncompleteHomeworks(studentId: string, pendingHwIds: number[], tenantId: string) {
    const supabaseAdmin = getAdminClient();

    try {
        const { data: holdResRows } = await supabaseAdmin
            .from('student_homework_result')
            .select('homework_id, status')
            .eq('student_id', studentId)
            .in('homework_id', pendingHwIds);
        const excludedHwIdSet = new Set(
            (holdResRows || [])
                .filter((r: any) => ['제출완료', '채점완료', '완료', '최종완료', '보류'].includes(String(r.status || '').trim()))
                .map((r: any) => Number(r.homework_id))
        );
        const activePendingHwIds = (pendingHwIds || []).filter((id) => !excludedHwIdSet.has(Number(id)));
        if (activePendingHwIds.length === 0) return { success: true };

        const { data: hwData, error: hwErr } = await supabaseAdmin.from('homework_assignment')
            .select(`
                homework_id, 
                class_id, 
                homework_title, 
                target_questions,
                class ( instructor_id )
            `)
            .in('homework_id', activePendingHwIds);
        
        if (hwErr) throw hwErr;

        const { data: hwAnsData } = await supabaseAdmin.from('student_homework_answer')
            .select('homework_id, tq_id')
            .eq('student_id', studentId)
            .in('homework_id', activePendingHwIds)
            .in('grading_code', ['O', 'TO', 'RO', 'TC', 'a', 'b', 'c']);

        const hwResolvedMap = new Map<number, Set<number>>();
        hwAnsData?.forEach((a: any) => {
            if (!hwResolvedMap.has(a.homework_id)) hwResolvedMap.set(a.homework_id, new Set());
            if (a.tq_id) hwResolvedMap.get(a.homework_id)!.add(a.tq_id);
        });

        let allTargetTqIds = new Set<number>();
        hwData?.forEach((hw: any) => {
            let tqs = [];
            try { tqs = typeof hw.target_questions === 'string' ? JSON.parse(hw.target_questions) : (hw.target_questions || []); } catch(e){}
            tqs.forEach((t: number) => allTargetTqIds.add(t));
        });

        const tqToQidMap = new Map<number, number>();
        if (allTargetTqIds.size > 0) {
            const { data: tqRows } = await supabaseAdmin.from('textbook_question')
                .select('tq_id, question_id')
                .in('tq_id', Array.from(allTargetTqIds));
            tqRows?.forEach((row: any) => { if (row.question_id) tqToQidMap.set(row.tq_id, row.question_id); });
        }

        const fallbackInstId = await getFallbackInstructorId(supabaseAdmin);

        for (const hw of (hwData as any[]) || []) {
            let tqs = [];
            try { tqs = typeof hw.target_questions === 'string' ? JSON.parse(hw.target_questions) : (hw.target_questions || []); } catch(e){}

            const resolvedTqIds = hwResolvedMap.get(hw.homework_id) || new Set();
            const unresolvedQids = tqs
                .filter((tq: number) => !resolvedTqIds.has(tq))
                .map((tq: number) => tqToQidMap.get(tq) || tq)
                .filter(Boolean);

            if (unresolvedQids.length > 0) {
                let currentInstId = fallbackInstId;
                if (hw.class && !Array.isArray(hw.class) && hw.class.instructor_id) {
                    currentInstId = hw.class.instructor_id;
                } else if (Array.isArray(hw.class) && hw.class[0]?.instructor_id) {
                    currentInstId = hw.class[0].instructor_id;
                }

                if (!currentInstId) {
                    throw new Error("시험지를 배부할 강사(instructor_id) 정보를 DB에서 찾을 수 없어 미완료과제 생성을 중단했습니다.");
                }

                const { data: masterData, error: masterErr } = await supabaseAdmin.from('exam_master').insert({
                    title: `[미완료과제] ${hw.homework_title}`,
                    exam_type: '미완료과제',
                    total_questions: unresolvedQids.length,
                    tenant_id: tenantId,
                    instructor_id: currentInstId, 
                    layout_settings: {
                        column: 2, split: 4, titleMode: 'all', template: 'basic1',
                        numberColor: '#175b6a', titleColor: '#002864', lineColor: '#94a3b8'
                    }
                }).select().single();

                if (masterErr) throw masterErr;

                if (masterData) {
                    const newExamId = masterData.exam_id;
                    const intScore = Math.round(100 / unresolvedQids.length);
                    const examItems = unresolvedQids.map((qId: number, idx: number) => ({
                        exam_id: newExamId,
                        question_id: String(qId),
                        sort_order: idx + 1,
                        assigned_score: intScore
                    }));

                    for (let i = 0; i < examItems.length; i += 100) {
                        await supabaseAdmin.from('exam_item').insert(examItems.slice(i, i + 100));
                    }

                    await supabaseAdmin.from('exam_assignment').insert({
                        exam_id: newExamId,
                        student_id: studentId,
                        class_id: hw.class_id,
                        status: '미응시',
                        tenant_id: tenantId
                    });
                }
            }

            const { data: existingResult } = await supabaseAdmin.from('student_homework_result')
                .select('hw_result_id')
                .eq('student_id', studentId)
                .eq('homework_id', hw.homework_id)
                .maybeSingle();

            if (existingResult) {
                await supabaseAdmin.from('student_homework_result')
                    .update({ status: '완료' })
                    .eq('hw_result_id', existingResult.hw_result_id);
            } else {
                await supabaseAdmin.from('student_homework_result')
                    .insert({ student_id: studentId, homework_id: hw.homework_id, status: '완료' });
            }
        }

        return { success: true };
    } catch (err: any) {
        console.error(err);
        return { success: false, error: err.message };
    }
}

// 🌟 [통합] 오답 클리닉 생성용
export async function generateIncorrectClinic(params: {
    studentId: string;
    studentName: string;
    targetClassId: string | null;
    targetInstructorId: string | null; 
    uniqueQids: number[];
    tenantId: string;
}) {
    const supabaseAdmin = getAdminClient();
    const { studentId, studentName, targetClassId, targetInstructorId, uniqueQids: rawUniqueQids, tenantId } = params;

    return withExamWriteLock(`student_clinic:${studentId}`, async () => {
        try {
            // 🛡️ [대외비 2차 방어막] 누적 오답 모음 생성 시 입학테스트·진단평가 문항을 서버에서 강제 필터링 + 고유 ID 중복 제거
            const filteredQids = await filterNonConfidentialQids(supabaseAdmin, rawUniqueQids || []);
            const uniqueQids = Array.from(
                new Set(filteredQids.map((id) => normalizeServerQuestionId(id)).filter(Boolean))
            );
            if (uniqueQids.length === 0) {
                return { success: false, error: "정정할 일반 오답 문항이 없습니다. (진단평가 문항은 대외비로 제외됩니다)" };
            }
            const { data: rawOldPrints } = await supabaseAdmin.from('exam_assignment')
                .select('assignment_id, exam_id, exam_master!inner(exam_type, title)')
                .eq('student_id', studentId)
                .in('status', ['미응시', '진행중', '대기'])
                .eq('exam_master.exam_type', '오답프린트');

            // 1번 박스에 배부된 주차별 오답프린트(x주차 오답프린트 / x주차 오답)는 삭제 대상에서 제외
            const oldPrints = (rawOldPrints || []).filter((p: any) => {
                const m = Array.isArray(p.exam_master) ? p.exam_master[0] : p.exam_master;
                const t = String(m?.title || '').trim();
                if (!t.includes('[통합]') && /([0-9xX]+\s*주차|주차)/.test(t) && /오답\s*(프린트)?/.test(t)) {
                    return false;
                }
                return true;
            });
                
            let finalInstructorId = targetInstructorId;
            if (!finalInstructorId) {
                finalInstructorId = await getFallbackInstructorId(supabaseAdmin);
            }
            if (!finalInstructorId) {
                throw new Error("시험지를 배부할 강사(instructor_id) 정보를 DB에서 찾을 수 없어 통합 오답 생성을 중단했습니다.");
            }

            // 🌟 기존 미완료 [통합] 오답 클리닉이 있으면 첫 번째 배정(assignment_id)을 삭제하지 않고 재사용하여
            // 중복 클릭·재진입·다중 탭에서 student_answer_exam_assignment_id_fkey (23503) 외래키 에러가 발생하는 것을 원천 차단
            if (oldPrints && oldPrints.length > 0) {
                const primaryPrint = oldPrints[0];
                const extraPrints = oldPrints.slice(1);

                if (extraPrints.length > 0) {
                    const extraAssignIds = extraPrints.map((p: any) => p.assignment_id);
                    const extraExamIds = extraPrints.map((p: any) => p.exam_id);
                    await supabaseAdmin.from('student_answer').delete().in('exam_assignment_id', extraAssignIds);
                    await supabaseAdmin.from('exam_assignment').delete().in('assignment_id', extraAssignIds);
                    await supabaseAdmin.from('exam_item').delete().in('exam_id', extraExamIds);
                    await supabaseAdmin.from('exam_master').delete().in('exam_id', extraExamIds);
                }

                await supabaseAdmin.from('student_answer').delete().eq('exam_assignment_id', primaryPrint.assignment_id);
                await supabaseAdmin.from('exam_item').delete().eq('exam_id', primaryPrint.exam_id);

                await supabaseAdmin.from('exam_master').update({
                    title: `[통합] ${studentName} 오답 클리닉`,
                    sub_title: '누적 오답 모음',
                    total_questions: uniqueQids.length,
                    instructor_id: finalInstructorId,
                }).eq('exam_id', primaryPrint.exam_id);

                const intScore = Math.round(100 / (uniqueQids.length || 1));
                const examItems = uniqueQids.map((qId, idx) => ({
                    exam_id: primaryPrint.exam_id,
                    question_id: String(qId),
                    sort_order: idx + 1,
                    assigned_score: intScore
                }));

                for (let i = 0; i < examItems.length; i += 100) {
                    await supabaseAdmin.from('exam_item').insert(examItems.slice(i, i + 100));
                }

                await dedupeAndSyncExamItems(supabaseAdmin, primaryPrint.exam_id);

                await supabaseAdmin.from('exam_assignment').update({
                    class_id: targetClassId,
                    status: '미응시'
                }).eq('assignment_id', primaryPrint.assignment_id);

                return { success: true, assignmentId: primaryPrint.assignment_id };
            }

            const { data: masterData, error: masterErr } = await supabaseAdmin.from('exam_master').insert({
                title: `[통합] ${studentName} 오답 클리닉`,
                sub_title: '누적 오답 모음',
                exam_type: '오답프린트',
                total_questions: uniqueQids.length,
                tenant_id: tenantId,
                instructor_id: finalInstructorId,
                layout_settings: {
                    column: 2,
                    split: 4,
                    titleMode: 'all',
                    template: 'basic1',
                    numberColor: '#175b6a',
                    titleColor: '#002864',
                    lineColor: '#94a3b8'
                }
            }).select().single();
            
            if (masterErr || !masterData) {
                throw new Error(masterErr?.message || "시험지 생성을 실패했습니다.");
            }

            const newExamId = masterData.exam_id;
            const intScore = Math.round(100 / (uniqueQids.length || 1));
            
            const examItems = uniqueQids.map((qId, idx) => ({
                exam_id: newExamId,
                question_id: String(qId),
                sort_order: idx + 1,
                assigned_score: intScore
            }));
            
            for (let i = 0; i < examItems.length; i += 100) {
                await supabaseAdmin.from('exam_item').insert(examItems.slice(i, i + 100));
            }

            await dedupeAndSyncExamItems(supabaseAdmin, newExamId);
            
            const { data: assignData, error: assignErr } = await supabaseAdmin.from('exam_assignment').insert({
                exam_id: newExamId,
                student_id: studentId,
                class_id: targetClassId,
                status: '미응시',
                tenant_id: tenantId
            }).select().single();

            if (assignErr || !assignData) {
                throw new Error(assignErr?.message || "시험지 배부를 실패했습니다.");
            }

            return { success: true, assignmentId: assignData.assignment_id };
        } catch (err: any) {
            console.error(err);
            return { success: false, error: err.message };
        }
    });
}

// 🌟 [신규] 클리닉 뷰어(학생 화면)에서 오답 프린트 생성/병합 (Service Role Key로 exam_master RLS 위반 원천 차단)
export async function generateIncorrectPrintServerAction(params: {
    studentId: string;
    studentName: string;
    incQIds: (number | string)[];
    sourceTitle: string;
    syncIncorrectRecord?: boolean;
    statusMap?: Record<string | number, string>;
}) {
    const supabaseAdmin = getAdminClient();
    const { studentId, studentName, incQIds, sourceTitle, syncIncorrectRecord = true, statusMap } = params;
    if (isConfidentialExamText(sourceTitle)) return { success: true };
    const rawUIds = Array.from(new Set((incQIds || []).map(normalizeServerQuestionId).filter(Boolean)));
    if (rawUIds.length === 0) return { success: true };

    return withExamWriteLock(`student_inc_print:${studentId}`, async () => {
        try {
            const filteredUIds = await filterNonConfidentialQids(supabaseAdmin, rawUIds);
            const uIds = Array.from(new Set(filteredUIds.map(normalizeServerQuestionId).filter(Boolean)));
            if (uIds.length === 0) return { success: true };
            if (syncIncorrectRecord) {
                const incUpserts = uIds.map(qid => ({
                    student_id: studentId,
                    question_id: qid,
                    source_type: '시험지',
                    status: statusMap?.[qid] || 'X',
                    resolved_at: null
                }));
                await supabaseAdmin.from('student_incorrect_record').upsert(incUpserts, { onConflict: 'student_id, question_id' });
            }

            const cleanSourceTitle = (sourceTitle || '클리닉').replace(new RegExp(`^\\[${studentName}\\]\\s*`), '').trim();
            const title = `[${studentName}] ${cleanSourceTitle} 오답 프린트`;

            const { data: exMasters } = await supabaseAdmin.from('exam_master')
                .select('exam_id, created_at')
                .eq('title', title)
                .eq('exam_type', '오답프린트')
                .order('created_at', { ascending: false })
                .limit(10);

            let existingExamId: string | null = null;
            let merged = false;

            if (exMasters && exMasters.length > 0) {
                const todayStr = getKSTDateString();
                const validMasters = exMasters.filter((m: any) => {
                    const createdAtKST = new Date(new Date(m.created_at).getTime() + 9 * 60 * 60 * 1000).toISOString().split('T')[0];
                    return createdAtKST === todayStr;
                });

                if (validMasters.length > 0) {
                    const examIds = validMasters.map((m: any) => m.exam_id);
                    const { data: assignments } = await supabaseAdmin.from('exam_assignment')
                        .select('assignment_id, exam_id')
                        .eq('student_id', studentId)
                        .in('exam_id', examIds)
                        .eq('status', '미응시')
                        .limit(1);

                    if (assignments && assignments.length > 0) {
                        existingExamId = assignments[0].exam_id;
                    }
                }
            }

            if (existingExamId) {
                const { data: existingItems } = await supabaseAdmin
                    .from('exam_item')
                    .select('question_id, sort_order')
                    .eq('exam_id', existingExamId);
                const existingQIds = new Set((existingItems || []).map((item: any) => normalizeServerQuestionId(item.question_id)));
                const newQIds = uIds.filter(id => !existingQIds.has(normalizeServerQuestionId(id)));

                if (newQIds.length > 0) {
                    const maxSortOrder = Math.max(
                        0,
                        ...(existingItems || []).map((it: any) => Number(it.sort_order) || 0)
                    );
                    const newTotal = existingQIds.size + newQIds.length;
                    // exam_item.assigned_score 컬럼이 integer 타입이므로 소수점(예: 33.33) 전달 시 22P02 에러가 발생하는 것을 방지하기 위해 정수 반올림 처리
                    const newScore = Math.round(100 / (newTotal || 1));
                    const itemsToInsert = newQIds.map((qid, i) => ({
                        exam_id: existingExamId, question_id: String(qid), sort_order: maxSortOrder + i + 1, assigned_score: newScore
                    }));
                    const { error: insErr } = await supabaseAdmin.from('exam_item').insert(itemsToInsert);
                    if (insErr) throw insErr;

                    const synced = await dedupeAndSyncExamItems(supabaseAdmin, existingExamId);
                    const finalScore = Math.round(100 / (synced.uniqueCount || newTotal || 1));
                    await supabaseAdmin.from('exam_item').update({ assigned_score: finalScore }).eq('exam_id', existingExamId);
                } else {
                    await dedupeAndSyncExamItems(supabaseAdmin, existingExamId);
                }
                merged = true;
            }

            if (!merged) {
                const { data: clsRows } = await supabaseAdmin.from('enrollment').select('class_id, status, end_date, class(instructor_id, tenant_id)').eq('student_id', studentId);
                const cls = (clsRows || []).find((e: any) => !isEndedEnrollment(e)) || clsRows?.[0];
                const classData: any = Array.isArray(cls?.class) ? cls?.class[0] : cls?.class;
                let instId = classData?.instructor_id;
                const tenantId = classData?.tenant_id || null;
                const classId = cls?.class_id || null;

                if (!instId) {
                    instId = await getFallbackInstructorId(supabaseAdmin);
                }
                if (!instId) return { success: false, error: '강사 정보를 찾을 수 없습니다.' };

                const { data: ex, error: exErr } = await supabaseAdmin.from('exam_master').insert({
                    title,
                    exam_type: '오답프린트',
                    instructor_id: instId,
                    total_questions: uIds.length,
                    tenant_id: tenantId
                }).select().single();

                if (exErr || !ex) {
                    throw new Error(exErr?.message || '오답프린트 exam_master 생성 실패');
                }

                // exam_item.assigned_score가 integer 타입이므로 정수로 반올림하여 저장 (채점/뷰어에서는 100 / 문항수로 정밀 계산됨)
                const intScore = Math.round(100 / (uIds.length || 1));
                const items = uIds.map((qid, i) => ({
                    exam_id: ex.exam_id,
                    question_id: String(qid),
                    sort_order: i + 1,
                    assigned_score: intScore
                }));
                const { error: itemErr } = await supabaseAdmin.from('exam_item').insert(items);
                if (itemErr) throw itemErr;

                await dedupeAndSyncExamItems(supabaseAdmin, ex.exam_id);

                await supabaseAdmin.from('exam_assignment').insert({
                    exam_id: ex.exam_id,
                    student_id: studentId,
                    class_id: classId,
                    status: '미응시',
                    tenant_id: tenantId
                });
            }

            return { success: true };
        } catch (e: any) {
            console.error('generateIncorrectPrintServerAction 오류:', e);
            return { success: false, error: e?.message };
        }
    });
}

// 🌟 [신규] 클리닉 뷰어(학생 화면)에서 미완료 프린트 생성/병합 (Service Role Key로 exam_master RLS 위반 원천 차단)
export async function generateOverduePrintServerAction(params: {
    studentId: string;
    studentName: string;
    uIds: (number | string)[];
    sourceTitle: string;
}) {
    const supabaseAdmin = getAdminClient();
    const { studentId, studentName, uIds: rawIds, sourceTitle } = params;
    const uIds = Array.from(new Set((rawIds || []).map(normalizeServerQuestionId).filter(Boolean)));
    if (uIds.length === 0) return { success: true };

    return withExamWriteLock(`student_ov_print:${studentId}`, async () => {
        try {
            const cleanSourceTitle = (sourceTitle || '클리닉').replace(new RegExp(`^\\[${studentName}\\]\\s*`), '').trim();
            const title = `[${studentName}] ${cleanSourceTitle} 미완료 프린트`;

            const { data: exMasters } = await supabaseAdmin.from('exam_master')
                .select('exam_id, created_at')
                .eq('title', title)
                .eq('exam_type', '미완료과제')
                .order('created_at', { ascending: false })
                .limit(10);

            let existingExamId: string | null = null;
            let merged = false;

            if (exMasters && exMasters.length > 0) {
                const todayStr = getKSTDateString();
                const validMasters = exMasters.filter((m: any) => {
                    const createdAtKST = new Date(new Date(m.created_at).getTime() + 9 * 60 * 60 * 1000).toISOString().split('T')[0];
                    return createdAtKST === todayStr;
                });

                if (validMasters.length > 0) {
                    const examIds = validMasters.map((m: any) => m.exam_id);
                    const { data: assignments } = await supabaseAdmin.from('exam_assignment')
                        .select('assignment_id, exam_id')
                        .eq('student_id', studentId)
                        .in('exam_id', examIds)
                        .eq('status', '미응시')
                        .limit(1);

                    if (assignments && assignments.length > 0) {
                        existingExamId = assignments[0].exam_id;
                    }
                }
            }

            if (existingExamId) {
                const { data: existingItems } = await supabaseAdmin
                    .from('exam_item')
                    .select('question_id, sort_order')
                    .eq('exam_id', existingExamId);
                const existingQIds = new Set((existingItems || []).map((item: any) => normalizeServerQuestionId(item.question_id)));
                const newQIds = uIds.filter(id => !existingQIds.has(normalizeServerQuestionId(id)));

                if (newQIds.length > 0) {
                    const maxSortOrder = Math.max(
                        0,
                        ...(existingItems || []).map((it: any) => Number(it.sort_order) || 0)
                    );
                    const newTotal = existingQIds.size + newQIds.length;
                    // exam_item.assigned_score가 integer 타입이므로 정수로 반올림하여 22P02 에러 원천 차단
                    const newScore = Math.round(100 / (newTotal || 1));
                    const itemsToInsert = newQIds.map((qid, i) => ({
                        exam_id: existingExamId, question_id: String(qid), sort_order: maxSortOrder + i + 1, assigned_score: newScore
                    }));
                    const { error: insErr } = await supabaseAdmin.from('exam_item').insert(itemsToInsert);
                    if (insErr) throw insErr;

                    const synced = await dedupeAndSyncExamItems(supabaseAdmin, existingExamId);
                    const finalScore = Math.round(100 / (synced.uniqueCount || newTotal || 1));
                    await supabaseAdmin.from('exam_item').update({ assigned_score: finalScore }).eq('exam_id', existingExamId);
                } else {
                    await dedupeAndSyncExamItems(supabaseAdmin, existingExamId);
                }
                merged = true;
            }

            if (!merged) {
                const { data: clsRows } = await supabaseAdmin.from('enrollment').select('class_id, status, end_date, class(instructor_id, tenant_id)').eq('student_id', studentId);
                const cls = (clsRows || []).find((e: any) => !isEndedEnrollment(e)) || clsRows?.[0];
                const classData: any = Array.isArray(cls?.class) ? cls?.class[0] : cls?.class;
                let instId = classData?.instructor_id;
                const tenantId = classData?.tenant_id || null;
                const classId = cls?.class_id || null;

                if (!instId) {
                    instId = await getFallbackInstructorId(supabaseAdmin);
                }
                if (!instId) return { success: false, error: '강사 정보를 찾을 수 없습니다.' };

                const { data: ex, error: exErr } = await supabaseAdmin.from('exam_master').insert({
                    title,
                    exam_type: '미완료과제',
                    instructor_id: instId,
                    total_questions: uIds.length,
                    tenant_id: tenantId
                }).select().single();

                if (exErr || !ex) {
                    throw new Error(exErr?.message || '미완료과제 exam_master 생성 실패');
                }

                const intScore = Math.round(100 / (uIds.length || 1));
                const items = uIds.map((qid, i) => ({
                    exam_id: ex.exam_id,
                    question_id: String(qid),
                    sort_order: i + 1,
                    assigned_score: intScore
                }));
                const { error: itemErr } = await supabaseAdmin.from('exam_item').insert(items);
                if (itemErr) throw itemErr;

                await dedupeAndSyncExamItems(supabaseAdmin, ex.exam_id);

                await supabaseAdmin.from('exam_assignment').insert({
                    exam_id: ex.exam_id,
                    student_id: studentId,
                    status: '미응시',
                    class_id: classId,
                    tenant_id: tenantId
                });
            }

            return { success: true };
        } catch (e: any) {
            console.error('generateOverduePrintServerAction 오류:', e);
            return { success: false, error: e?.message };
        }
    });
}

// 🌟 [신규] 클리닉 뷰어에서 기존 오답 프린트에 문항 추가 시 Service Role Key 사용
export async function appendToExistingIncorrectPrintAction(studentId: string, questionId: string | number) {
    const normQId = normalizeServerQuestionId(questionId);
    if (!studentId || !normQId) return { success: false };
    const supabaseAdmin = getAdminClient();

    return withExamWriteLock(`student_inc_print:${studentId}`, async () => {
        try {
            const safeQids = await filterNonConfidentialQids(supabaseAdmin, [normQId]);
            if (safeQids.length === 0) return { success: true };
            const { data: assignments } = await supabaseAdmin.from('exam_assignment')
                .select('assignment_id, exam_id, status, exam_master!inner(exam_type, total_questions)')
                .eq('student_id', studentId)
                .eq('exam_master.exam_type', '오답프린트')
                .not('status', 'in', '("제출완료", "채점완료", "완료")')
                .order('created_at', { ascending: false })
                .limit(1);

            if (assignments && assignments.length > 0) {
                const assign = assignments[0];
                const examId = assign.exam_id;

                // ⚠️ maybeSingle()은 기존 중복 행이 2개 이상일 때 PGRST116 에러(data: null)를 반환하여
                // 매번 중복 문항을 무한 추가하는 버그를 유발하므로 전체 문항을 조회하여 정확히 판별합니다.
                const { data: allItems } = await supabaseAdmin.from('exam_item')
                    .select('exam_item_id, question_id, sort_order')
                    .eq('exam_id', examId);

                const existingSet = new Set(
                    (allItems || []).map((row: any) => normalizeServerQuestionId(row.question_id)).filter(Boolean)
                );

                if (!existingSet.has(normQId)) {
                    const maxSortOrder = Math.max(
                        0,
                        ...(allItems || []).map((row: any) => Number(row.sort_order) || 0)
                    );
                    const nextSortOrder = maxSortOrder + 1;
                    const expectedTotal = existingSet.size + 1;
                    const intScore = Math.round(100 / (expectedTotal || 1));
                    await supabaseAdmin.from('exam_item').insert({
                        exam_id: examId,
                        question_id: normQId,
                        sort_order: nextSortOrder,
                        assigned_score: intScore
                    });
                }

                await dedupeAndSyncExamItems(supabaseAdmin, examId);
            }
            return { success: true };
        } catch (err: any) {
            console.error('appendToExistingIncorrectPrintAction 실패:', err);
            return { success: false, error: err?.message };
        }
    });
}

// 🌟 [신규] 학습관리(/learning) 및 타임라인에서 오답유사 클리닉 문제지 생성 및 배부 (RLS 우회 보장)
export async function createClinicExamBundleAction(params: {
    title: string;
    subTitle: string;
    examType: string;
    instructorId?: string | null;
    tenantId?: string | null;
    layoutSettings?: any;
    questionIds: (string | number)[];
    studentId: string;
    classId?: string | null;
    createClinicTasks?: boolean;
}) {
    const supabaseAdmin = getAdminClient();
    const {
        title,
        subTitle,
        examType,
        instructorId,
        tenantId,
        layoutSettings,
        questionIds: rawQuestionIds,
        studentId,
        classId,
        createClinicTasks = true
    } = params;

    const questionIds = Array.from(
        new Set((rawQuestionIds || []).map(normalizeServerQuestionId).filter(Boolean))
    );
    if (questionIds.length === 0) {
        return { success: false, error: '출제할 문항이 없습니다.' };
    }

    return withExamWriteLock(`student_bundle:${studentId}`, async () => {
        try {
            let finalInstId = instructorId || null;
            if (!finalInstId) {
                finalInstId = await getFallbackInstructorId(supabaseAdmin);
            }

            const { data: masterData, error: mstErr } = await supabaseAdmin.from('exam_master').insert({
                title,
                sub_title: subTitle,
                exam_type: examType,
                total_questions: questionIds.length,
                instructor_id: finalInstId,
                tenant_id: tenantId || null,
                layout_settings: layoutSettings || {
                    column: 2,
                    split: 4,
                    titleMode: 'all',
                    template: 'basic1',
                    numberColor: '#175b6a',
                    titleColor: '#002864',
                    lineColor: '#94a3b8'
                }
            }).select().single();

            if (mstErr || !masterData) {
                throw new Error(mstErr?.message || '시험지 마스터 생성 실패');
            }

            const newExamId = masterData.exam_id;
            const intScore = Math.round(100 / (questionIds.length || 1));
            const examItems = questionIds.map((qId, idx) => ({
                exam_id: newExamId,
                question_id: String(qId),
                sort_order: idx + 1,
                assigned_score: intScore
            }));

            for (let i = 0; i < examItems.length; i += 100) {
                const { error: itemsErr } = await supabaseAdmin.from('exam_item').insert(examItems.slice(i, i + 100));
                if (itemsErr) throw new Error(`문항 저장 실패: ${itemsErr.message}`);
            }

            await dedupeAndSyncExamItems(supabaseAdmin, newExamId);

            const { error: assignErr } = await supabaseAdmin.from('exam_assignment').insert({
                exam_id: newExamId,
                student_id: studentId,
                class_id: classId || null,
                status: '미응시',
                tenant_id: tenantId || null
            });
            if (assignErr) throw new Error(`학생 배부 실패: ${assignErr.message}`);

            if (createClinicTasks) {
                const tasks = questionIds.map(qId => ({
                    student_id: studentId,
                    task_type: '유형오답클리닉',
                    question_id: String(qId),
                    status: '대기'
                }));
                for (let i = 0; i < tasks.length; i += 100) {
                    await supabaseAdmin.from('clinic_task').insert(tasks.slice(i, i + 100));
                }
            }

            return { success: true, examId: newExamId };
        } catch (err: any) {
            console.error('createClinicExamBundleAction 실패:', err);
            return { success: false, error: err?.message };
        }
    });
}

// 🌟 [신규] exam_master 필드 업데이트 서버 액션 (RLS 우회 보장)
export async function updateExamMasterFieldsAction(examId: string, fields: Record<string, any>) {
    if (!examId) return { success: false, error: 'examId가 없습니다.' };
    const supabaseAdmin = getAdminClient();
    try {
        // 출제할 때 유형만 '과제'로 바뀌는 것은 내용 수정이 아니므로 허용
        const isPublishTypeSync = Object.keys(fields).length === 1 && fields.exam_type === '과제';
        if (!isPublishTypeSync && (await isExamReadOnlyForCaller(supabaseAdmin, examId))) {
            return { success: false, error: EXAM_READ_ONLY_MESSAGE };
        }
        const { error } = await supabaseAdmin.from('exam_master').update(fields).eq('exam_id', examId);
        if (error) throw error;
        return { success: true };
    } catch (err: any) {
        console.error('updateExamMasterFieldsAction 실패:', err);
        return { success: false, error: err?.message };
    }
}

async function trySyncClinicExamLineageColumns(
    supabaseAdmin: ReturnType<typeof getAdminClient>,
    examId: string,
    lineage: {
        rootExamId: string;
        versionNo: number;
        isArchived: boolean;
        archivedAt?: string | null;
    }
) {
    try {
        await supabaseAdmin
            .from("exam_master")
            .update({
                root_exam_id: lineage.rootExamId,
                version_no: lineage.versionNo,
                is_archived: lineage.isArchived,
                archived_at: lineage.archivedAt ?? null,
            })
            .eq("exam_id", examId);
    } catch {
        // 선택적 DDL 실행 전에도 layout_settings.lineage 기반으로 안전하게 동작
    }
}

// 🌟 [신규] 시험지 뷰어(/exam/viewer)에서 exam_master 생성/갱신 및 문항 저장 (RLS 우회 보장)
export async function saveExamViewerMasterAction(params: {
    targetExamIdToRebuild?: string | null;
    examId?: string | null;
    isRebuildOrNew: boolean;
    masterPayload: Record<string, any>;
    preItems?: { question_id: any; sort_order: number; assigned_score: number | null }[];
    editOriginalAssignId?: string | number | null;
    duplicateSourceExamId?: string | null;
    forceInPlaceRebuild?: boolean;
    migratePendingAssignments?: boolean;
}) {
    const supabaseAdmin = getAdminClient();
    const {
        targetExamIdToRebuild,
        examId,
        isRebuildOrNew,
        masterPayload,
        preItems = [],
        editOriginalAssignId = null,
        duplicateSourceExamId = null,
        forceInPlaceRebuild = false,
        migratePendingAssignments = true,
    } = params;

    const lockKey = `exam:${targetExamIdToRebuild || examId || `new_${masterPayload?.instructor_id || 'anon'}`}`;

    return withExamWriteLock(lockKey, async () => {
        try {
            let finalExamId = examId || null;
            let forkedFromShared = false;
            let versionReplaced = false;
            let newVersionNo: number | null = null;
            let migratedPendingCount = 0;

            // 최고관리자가 만든 문제지: 다른 사람은 원본 수정도, 사본을 만들어 고치는 것도 할 수 없음
            const lockTargetId = (isRebuildOrNew ? targetExamIdToRebuild : examId) || duplicateSourceExamId;
            if (lockTargetId && (await isExamReadOnlyForCaller(supabaseAdmin, String(lockTargetId)))) {
                throw new Error(EXAM_READ_ONLY_MESSAGE);
            }

            if (isRebuildOrNew) {
                // 동일 question_id 중복 저장 원천 방지 (첫 등장 순서 보존)
                const seenQIds = new Set<string>();
                const dedupedPreItems: { question_id: string; sort_order: number; assigned_score: number | null }[] = [];
                for (const it of preItems) {
                    const qKey = normalizeServerQuestionId(it?.question_id);
                    if (!qKey || qKey === "null" || qKey === "undefined") continue;
                    if (seenQIds.has(qKey)) continue;
                    seenQIds.add(qKey);
                    dedupedPreItems.push({
                        question_id: qKey,
                        sort_order: dedupedPreItems.length + 1,
                        assigned_score: it?.assigned_score ?? null,
                    });
                }

                if (dedupedPreItems.length === 0) {
                    throw new Error("저장할 유효 문항이 없어 기존 문제지 보호를 위해 저장을 중단했습니다.");
                }

                const normalizedPayload: Record<string, any> = {
                    ...masterPayload,
                    total_questions: dedupedPreItems.length,
                };

                // 🛡️ 1) 개별 학생 타임라인/채점창에서 [문제 수정] 진입 (editOriginalAssignId 존재)
                let shouldForkInsteadOfRebuild = false;
                if (targetExamIdToRebuild && editOriginalAssignId) {
                    const { count: sharedAssignCount } = await supabaseAdmin
                        .from("exam_assignment")
                        .select("assignment_id", { count: "exact", head: true })
                        .eq("exam_id", targetExamIdToRebuild);
                    if ((sharedAssignCount || 0) >= 2) {
                        shouldForkInsteadOfRebuild = true;
                    }
                }

                // 🛡️ 2) 문제지 보관함/뷰어에서 공용 시험지 문항 수정 진입 (!editOriginalAssignId)
                // 이미 학생에게 배부된 시험지라면(directAssignments.length > 0), 강제 직접복구(forceInPlaceRebuild)가 아닌 한
                // 구버전을 자동 아카이브(보관)하고 새 버전으로 교체하여 과거 채점 기록 훼손을 원천 방지합니다.
                let shouldVersionReplace = false;
                let origExamRow: any = null;
                let origDirectAssignments: any[] = [];

                if (targetExamIdToRebuild) {
                    const [{ data: fetchedOrig }, { data: fetchedAssigns }] = await Promise.all([
                        supabaseAdmin
                            .from("exam_master")
                            .select("exam_id, tenant_id, layout_settings, instructor_id")
                            .eq("exam_id", targetExamIdToRebuild)
                            .maybeSingle(),
                        supabaseAdmin
                            .from("exam_assignment")
                            .select("assignment_id, status, created_at")
                            .eq("exam_id", targetExamIdToRebuild),
                    ]);
                    origExamRow = fetchedOrig;
                    origDirectAssignments = fetchedAssigns || [];

                    // 최고관리자가 선생님 문제지를 고쳐도 만든 사람은 그대로 두어, 선생님이 자기 문제지를 못 고치게 되는 일을 막음
                    const origOwnerId = origExamRow?.instructor_id;
                    if (
                        !shouldForkInsteadOfRebuild &&
                        origOwnerId &&
                        normalizedPayload.instructor_id &&
                        origOwnerId !== normalizedPayload.instructor_id &&
                        (await isSuperAdminId(supabaseAdmin, normalizedPayload.instructor_id)) &&
                        !(await isSuperAdminId(supabaseAdmin, origOwnerId))
                    ) {
                        normalizedPayload.instructor_id = origOwnerId;
                    }

                    if (!editOriginalAssignId && origDirectAssignments.length > 0 && !forceInPlaceRebuild) {
                        shouldVersionReplace = true;
                    }
                }

                if (shouldVersionReplace && origExamRow && targetExamIdToRebuild) {
                    const origLineage = getExamLineage(origExamRow);
                    const rootExamId = origLineage.rootExamId || String(targetExamIdToRebuild);
                    const effTenantId = origExamRow.tenant_id || normalizedPayload.tenant_id;

                    let maxExistingVersion = origLineage.versionNo || 1;
                    if (effTenantId) {
                        for (let from = 0; ; from += 1000) {
                            const { data: tenantExams, error: tenantExamsErr } = await supabaseAdmin
                                .from("exam_master")
                                .select("exam_id, layout_settings")
                                .eq("tenant_id", effTenantId)
                                .order("created_at", { ascending: false })
                                .order("exam_id", { ascending: false })
                                .range(from, from + 999);
                            if (tenantExamsErr || !tenantExams || tenantExams.length === 0) break;
                            tenantExams.forEach((ex: any) => {
                                const lin = getExamLineage(ex);
                                if (lin.rootExamId === rootExamId && lin.versionNo > maxExistingVersion) {
                                    maxExistingVersion = lin.versionNo;
                                }
                            });
                            if (tenantExams.length < 1000) break;
                        }
                    }
                    const nextVer = maxExistingVersion + 1;

                    const nextLayoutSettings = mergeLineageIntoLayoutSettings(
                        normalizedPayload.layout_settings,
                        {
                            rootExamId,
                            previousExamId: String(targetExamIdToRebuild),
                            replacedByExamId: null,
                            versionNo: nextVer,
                            isArchived: false,
                            archivedAt: null,
                        }
                    );

                    const { data: insertedNew, error: insertNewErr } = await supabaseAdmin
                        .from("exam_master")
                        .insert({
                            ...normalizedPayload,
                            layout_settings: nextLayoutSettings,
                        })
                        .select()
                        .single();
                    if (insertNewErr || !insertedNew) {
                        throw new Error(`개정 문제지 생성 실패: ${insertNewErr?.message || "알 수 없는 오류"}`);
                    }

                    finalExamId = insertedNew.exam_id;
                    versionReplaced = true;
                    newVersionNo = nextVer;

                    await trySyncClinicExamLineageColumns(supabaseAdmin, String(finalExamId), {
                        rootExamId,
                        versionNo: nextVer,
                        isArchived: false,
                        archivedAt: null,
                    });

                    // 구버전(origExamRow)은 문항과 기존 응시 기록을 그대로 보존한 채 아카이브(숨김) 처리
                    const nowIso = new Date().toISOString();
                    const archivedLayoutSettings = mergeLineageIntoLayoutSettings(
                        origExamRow.layout_settings,
                        {
                            rootExamId,
                            versionNo: origLineage.versionNo || 1,
                            isArchived: true,
                            archivedAt: nowIso,
                            replacedByExamId: String(finalExamId),
                        }
                    );
                    await supabaseAdmin
                        .from("exam_master")
                        .update({ layout_settings: archivedLayoutSettings })
                        .eq("exam_id", targetExamIdToRebuild);

                    await trySyncClinicExamLineageColumns(
                        supabaseAdmin,
                        String(targetExamIdToRebuild),
                        {
                            rootExamId,
                            versionNo: origLineage.versionNo || 1,
                            isArchived: true,
                            archivedAt: nowIso,
                        }
                    );

                    // 선택 옵션: 아직 한 문제도 풀지 않은 최근 3개월 내 '미응시' 학생은 새 개정판으로 안전 전환
                    if (migratePendingAssignments && finalExamId) {
                        const now = new Date();
                        const candidatePendingIds = origDirectAssignments
                            .filter(
                                (a: any) =>
                                    String(a?.status || "미응시").trim() === "미응시" &&
                                    isWithinRecentMonths(a?.created_at, 3, now)
                            )
                            .map((a: any) => a.assignment_id)
                            .filter(Boolean);

                        if (candidatePendingIds.length > 0) {
                            const { data: answeredRows } = await supabaseAdmin
                                .from("student_answer")
                                .select("exam_assignment_id")
                                .in("exam_assignment_id", candidatePendingIds);
                            const answeredIdSet = new Set(
                                (answeredRows || []).map((r: any) => String(r.exam_assignment_id))
                            );
                            const zeroAnswerPendingIds = candidatePendingIds.filter(
                                (aid: any) => !answeredIdSet.has(String(aid))
                            );
                            if (zeroAnswerPendingIds.length > 0) {
                                const { error: migErr } = await supabaseAdmin
                                    .from("exam_assignment")
                                    .update({ exam_id: finalExamId })
                                    .in("assignment_id", zeroAnswerPendingIds);
                                if (!migErr) {
                                    migratedPendingCount = zeroAnswerPendingIds.length;
                                }
                            }
                        }
                    }
                } else if (targetExamIdToRebuild && !shouldForkInsteadOfRebuild) {
                    // 미출제 시험지이거나 강제 직접복구인 경우: 기존 계보 메타데이터(lineage)가 있으면 보존하며 제자리 갱신
                    if (origExamRow) {
                        const origParsed = parseExamLayoutSettings(origExamRow.layout_settings);
                        if (origParsed?.lineage) {
                            normalizedPayload.layout_settings = mergeLineageIntoLayoutSettings(
                                normalizedPayload.layout_settings,
                                origParsed.lineage
                            );
                        }
                    }

                    const { error: rebuildErr } = await supabaseAdmin
                        .from("exam_master")
                        .update(normalizedPayload)
                        .eq("exam_id", targetExamIdToRebuild);
                    if (rebuildErr) throw new Error(`문제지 갱신 실패: ${rebuildErr.message}`);
                    finalExamId = targetExamIdToRebuild;

                    const { error: delErr } = await supabaseAdmin
                        .from("exam_item")
                        .delete()
                        .eq("exam_id", finalExamId);
                    if (delErr) throw new Error(`기존 문항 정리 실패: ${delErr.message}`);
                } else {
                    // 완전히 새로운 시험지(또는 복제후수정, 개인 맞춤 분기 사본)는 독립 계보(v1)로 시작하도록 기존 lineage 제거
                    if (normalizedPayload.layout_settings) {
                        normalizedPayload.layout_settings = stripLineageFromLayoutSettings(
                            normalizedPayload.layout_settings
                        );
                    }

                    const { data, error: insertErr } = await supabaseAdmin
                        .from("exam_master")
                        .insert(normalizedPayload)
                        .select()
                        .single();
                    if (insertErr || !data) throw new Error(`새 문제지 생성 실패: ${insertErr?.message || "알 수 없는 오류"}`);
                    finalExamId = data.exam_id;
                    forkedFromShared = shouldForkInsteadOfRebuild;

                    if (finalExamId) {
                        await trySyncClinicExamLineageColumns(supabaseAdmin, String(finalExamId), {
                            rootExamId: String(finalExamId),
                            versionNo: 1,
                            isArchived: false,
                            archivedAt: null,
                        });
                    }
                }

                if (dedupedPreItems.length > 0 && finalExamId) {
                    const items = dedupedPreItems.map((it) => ({
                        ...it,
                        assigned_score: it.assigned_score != null ? Math.round(Number(it.assigned_score)) : null,
                        exam_id: finalExamId,
                    }));
                    for (let i = 0; i < items.length; i += 100) {
                        const { error: itemsErr } = await supabaseAdmin.from("exam_item").insert(items.slice(i, i + 100));
                        if (itemsErr) throw new Error(`문항 저장 실패: ${itemsErr.message}`);
                    }

                    // 다중 서버 인스턴스 간 경쟁 상태까지 사후 검증·정리하여 2배 복제 현상 원천 차단
                    await dedupeAndSyncExamItems(supabaseAdmin, finalExamId);
                }
            } else {
                if (!finalExamId) throw new Error("저장할 문제지 ID가 없습니다.");
                // 레이아웃/제목만 저장할 때도 기존 layout_settings.lineage 정보가 증발하지 않도록 보존
                const payloadToUpdate = { ...masterPayload };
                if (payloadToUpdate.layout_settings) {
                    const { data: existingRow } = await supabaseAdmin
                        .from("exam_master")
                        .select("layout_settings")
                        .eq("exam_id", finalExamId)
                        .maybeSingle();
                    const existingParsed = parseExamLayoutSettings(existingRow?.layout_settings);
                    if (existingParsed?.lineage) {
                        payloadToUpdate.layout_settings = mergeLineageIntoLayoutSettings(
                            payloadToUpdate.layout_settings,
                            existingParsed.lineage
                        );
                    }
                }

                const { error: updateErr } = await supabaseAdmin
                    .from("exam_master")
                    .update(payloadToUpdate)
                    .eq("exam_id", finalExamId);
                if (updateErr) throw new Error(`레이아웃 설정 저장 실패: ${updateErr.message}`);
                await dedupeAndSyncExamItems(supabaseAdmin, finalExamId);
            }

            return {
                success: true,
                examId: finalExamId,
                forkedFromShared,
                versionReplaced,
                newVersionNo,
                migratedPendingCount,
            };
        } catch (err: any) {
            console.error("saveExamViewerMasterAction 실패:", err);
            return { success: false, error: err?.message };
        }
    });
}

// 🌟 [신규] student_incorrect_record의 누락된 question_id 자동 복구 및 중복(23505 uq_student_question) 병합/제거 서버 액션
export async function healStudentIncorrectRecordsAction(
    studentId: string,
    items: { record_id: number; tq_id: number; target_qid: string; status?: string }[]
) {
    if (!studentId || !items || items.length === 0) return { success: true };
    const supabaseAdmin = getAdminClient();

    try {
        const targetHealQids = Array.from(new Set(items.map((it) => String(it.target_qid)).filter(Boolean)));
        if (targetHealQids.length === 0) return { success: true };

        const { data: existingQidRows } = await supabaseAdmin
            .from("student_incorrect_record")
            .select("record_id, question_id, tq_id, status, resolved_at")
            .eq("student_id", studentId)
            .in("question_id", targetHealQids);

        const existingByQid = new Map<string, any>();
        (existingQidRows || []).forEach((row: any) => {
            if (row.question_id) existingByQid.set(String(row.question_id), row);
        });
        const claimedQids = new Set<string>(existingByQid.keys());

        for (const r of items) {
            const targetQid = String(r.target_qid || "");
            if (!targetQid) continue;

            if (claimedQids.has(targetQid)) {
                const existingRow = existingByQid.get(targetQid);
                if (existingRow && existingRow.record_id !== r.record_id) {
                    if (existingRow.resolved_at !== null) {
                        await supabaseAdmin
                            .from("student_incorrect_record")
                            .update({
                                status: r.status || "X",
                                resolved_at: null,
                                tq_id: existingRow.tq_id || r.tq_id
                            })
                            .eq("record_id", existingRow.record_id);
                    }
                }
                await supabaseAdmin
                    .from("student_incorrect_record")
                    .delete()
                    .eq("record_id", r.record_id);
            } else {
                claimedQids.add(targetQid);
                existingByQid.set(targetQid, { ...r, question_id: targetQid, resolved_at: null });
                await supabaseAdmin
                    .from("student_incorrect_record")
                    .update({ question_id: targetQid })
                    .eq("record_id", r.record_id);
            }
        }
        return { success: true };
    } catch (err: any) {
        console.error("healStudentIncorrectRecordsAction 실패:", err);
        return { success: false, error: err?.message };
    }
}