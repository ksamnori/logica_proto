// src/app/actions/admission.ts
"use server";

import { createClient } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache"; // 🌟 [추가] Next.js 캐시 초기화를 위한 함수 임포트
import { resolveServerTenantId } from "@/lib/serverTenant";
import { formatPhone, normalizeGrade, phoneVariants } from "@/lib/normalize";

const ENDED_ENROLLMENT_STATUSES = ["수강종료", "종료", "퇴원", "취소"];
function isActiveEnrollmentRow(e: any): boolean {
  if (!e) return false;
  if (ENDED_ENROLLMENT_STATUSES.includes(String(e.status || "").trim())) return false;
  if (e.end_date) return false;
  return true;
}

function parseLeadingPurposeTag(memoRaw: any): "[특강합류]" | "[과정점프]" | null {
  const s = String(memoRaw || "").trim();
  if (s.startsWith("[특강합류]")) return "[특강합류]";
  if (s.startsWith("[과정점프]")) return "[과정점프]";
  return null;
}

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;

const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
  auth: { autoRefreshToken: false, persistSession: false }
});

// 🌟 쿠키(`logica_tenant_id`) 우선 조회 + 만료 시 로그인 세션으로 DB 복구
async function getTenantId() {
  return resolveServerTenantId();
}

function buildStandardCandidateList(standardName: string): string[] {
  const raw = String(standardName || "").trim();
  const list: string[] = [];
  const pushUnique = (v: string) => {
    const t = String(v || "").trim();
    if (t && !list.includes(t)) list.push(t);
  };

  const midMatch =
    raw.match(/중(?:등|학교)?\s*([1-3])\s*[-_]\s*([1-2])/) ||
    raw.match(/\bM\s*([1-3])\s*[-_]\s*([1-2])/i);
  if (midMatch) {
    const mapped = `${parseInt(midMatch[1], 10) + 6}-${midMatch[2]}`;
    pushUnique(mapped);
    pushUnique(`${midMatch[1]}-${midMatch[2]}`);
    pushUnique(raw);
  }

  const matchTag = raw.match(/\d+-\d+/);
  const coreTag = matchTag ? matchTag[0] : raw;
  pushUnique(raw);
  pushUnique(coreTag);

  if (coreTag === "1-1") {
    pushUnique("7-1");
    pushUnique("중1-1");
    pushUnique("중등 1-1");
    pushUnique("2-2");
  } else if (coreTag === "7-1") {
    pushUnique("1-1");
    pushUnique("중1-1");
    pushUnique("중등 1-1");
  } else if (coreTag === "1-2") {
    pushUnique("7-2");
    pushUnique("7-1");
    pushUnique("2-2");
  } else if (coreTag === "2-1") {
    pushUnique("8-1");
    pushUnique("2-2");
  }

  return list;
}

function matchesStandardName(row: any, targetStd: string, coreTag: string): boolean {
  if (!row) return false;
  const candidates = [
    row.standard_name,
    row.standard,
    row.grade,
    row.level,
    row.name,
    row.title,
    row.exam_name,
  ]
    .filter((v) => v !== undefined && v !== null)
    .map((v) => String(v).trim());

  for (const val of candidates) {
    if (!val) continue;
    if (val === targetStd || val === coreTag) return true;
    const tagMatch = val.match(/\d+-\d+/);
    if (tagMatch && coreTag && tagMatch[0] === coreTag) return true;
    if (coreTag && val.includes(coreTag)) return true;
  }
  return false;
}

export async function fetchAdmissionStandardDataAction(standardName: string) {
  try {
    const rawStd = String(standardName || "").trim();
    const candidates = buildStandardCandidateList(rawStd);

    let metaRows: any[] = [];
    let baselineRow: any = null;
    let legacyMetaRows: any[] = [];
    let legacyBaselineRow: any = null;

    // 1. admission_standard_meta_2610 및 구 입학테스트용 admission_standard_meta 병렬 조회
    const [{ data: meta2610, error: meta2610Err }, { data: metaLegacy }] = await Promise.all([
      supabaseAdmin.from("admission_standard_meta_2610").select("*"),
      supabaseAdmin.from("admission_standard_meta").select("*"),
    ]);

    if (!meta2610Err && Array.isArray(meta2610) && meta2610.length > 0) {
      for (const cand of candidates) {
        const exact = meta2610.filter(
          (r: any) => String(r.standard_name ?? r.standard ?? "").trim() === cand
        );
        if (exact.length > 0) {
          metaRows = exact;
          break;
        }
      }
      if (metaRows.length === 0) {
        for (const cand of candidates) {
          const matched = meta2610.filter((r: any) => matchesStandardName(r, cand, cand));
          if (matched.length > 0) {
            metaRows = matched;
            break;
          }
        }
      }
    }

    if (Array.isArray(metaLegacy) && metaLegacy.length > 0) {
      for (const cand of candidates) {
        const exact = metaLegacy.filter(
          (r: any) => String(r.standard_name ?? r.standard ?? "").trim() === cand
        );
        if (exact.length > 0) {
          legacyMetaRows = exact;
          break;
        }
      }
      if (legacyMetaRows.length === 0) {
        for (const cand of candidates) {
          const matched = metaLegacy.filter((r: any) => matchesStandardName(r, cand, cand));
          if (matched.length > 0) {
            legacyMetaRows = matched;
            break;
          }
        }
      }
    }

    if (!metaRows || metaRows.length === 0) {
      metaRows = legacyMetaRows;
    }

    // 2. admission_standard_baseline_2610 및 구 입학테스트용 admission_standard_baseline 병렬 조회
    const [{ data: base2610, error: base2610Err }, { data: baseLegacy }] = await Promise.all([
      supabaseAdmin.from("admission_standard_baseline_2610").select("*"),
      supabaseAdmin.from("admission_standard_baseline").select("*"),
    ]);

    if (!base2610Err && Array.isArray(base2610) && base2610.length > 0) {
      for (const cand of candidates) {
        const found = base2610.find(
          (r: any) => String(r.standard_name ?? r.standard ?? "").trim() === cand
        );
        if (found) {
          baselineRow = found;
          break;
        }
      }
    }

    if (Array.isArray(baseLegacy) && baseLegacy.length > 0) {
      for (const cand of candidates) {
        const found = baseLegacy.find(
          (r: any) => String(r.standard_name ?? r.standard ?? "").trim() === cand
        );
        if (found) {
          legacyBaselineRow = found;
          break;
        }
      }
    }

    if (!baselineRow) {
      baselineRow = legacyBaselineRow;
    }

    return {
      success: true,
      metaRows: metaRows || [],
      baselineRow: baselineRow || null,
      legacyMetaRows: legacyMetaRows || [],
      legacyBaselineRow: legacyBaselineRow || null,
    };
  } catch (error: any) {
    return {
      success: false,
      metaRows: [],
      baselineRow: null,
      legacyMetaRows: [],
      legacyBaselineRow: null,
      message: error?.message || "기준표 로드 실패",
    };
  }
}

// 🌟 프론트엔드에서 명시적으로 tenantId를 넘겨줄 수 있도록 파라미터(clientTenantId) 추가
export async function assignStudents(sessionId: string, examId: string | null, studentIds: string[], clientTenantId?: string) {
  const tenantId = clientTenantId || await getTenantId();
  if (!tenantId) return { success: false, message: "소속 지점 정보(쿠키)가 없습니다. 다시 로그인해주세요." };

  try {
    const { data: sessionData } = await supabaseAdmin
      .from('admission_session')
      .select('tenant_id')
      .eq('admission_session_id', sessionId)
      .single();

    if (!sessionData || sessionData.tenant_id !== tenantId) {
      throw new Error("접근 권한이 없는 일정이거나 잘못된 요청입니다.");
    }

    const appData = studentIds.map(id => ({ admission_session_id: sessionId, student_id: id, status: '예약완료' }));
    const { error: appError } = await supabaseAdmin.from('admission_application').insert(appData);
    if (appError) throw new Error(`[입학 배정 에러] ${appError.message}`);

    if (examId && examId !== 'null' && examId !== '') {
      // 💡 [중요] exam_assignment에 tenant_id 값을 필수로 포함하여 Insert
      const shadowData = studentIds.map(id => ({ 
        student_id: id, 
        admission_session_id: sessionId, 
        exam_id: examId, 
        status: '미응시',
        tenant_id: tenantId 
      }));
      const { error: shadowError } = await supabaseAdmin.from('exam_assignment').insert(shadowData);
      if (shadowError) throw new Error(`[시험지 연결 에러] ${shadowError.message}`);
    }
    return { success: true };
  } catch (error: any) {
    return { success: false, message: error.message };
  }
}

export async function unassignStudentAction(studentId: string, sessionId: string) {
  const tenantId = await getTenantId();
  if (!tenantId) return { success: false, message: "인증이 만료되었습니다. 다시 로그인해주세요." };

  try {
    const { data: sessionData } = await supabaseAdmin.from('admission_session').select('tenant_id').eq('admission_session_id', sessionId).single();
    if (!sessionData || sessionData.tenant_id !== tenantId) throw new Error("권한이 없습니다.");

    const { data: assignments, error: fetchErr } = await supabaseAdmin.from('exam_assignment').select('assignment_id').eq('student_id', studentId).eq('admission_session_id', sessionId);
    if (fetchErr) throw new Error(fetchErr.message);
    
    if (assignments && assignments.length > 0) {
      for (let a of assignments) {
        await supabaseAdmin.from('student_answer').delete().eq('exam_assignment_id', a.assignment_id);
        await supabaseAdmin.from('student_exam_result').delete().eq('assignment_id', a.assignment_id);
        const { error: delAssignErr } = await supabaseAdmin.from('exam_assignment').delete().eq('assignment_id', a.assignment_id);
        if (delAssignErr) throw new Error(delAssignErr.message);
      }
    }
    const { error: delAppErr } = await supabaseAdmin.from('admission_application').delete().eq('admission_session_id', sessionId).eq('student_id', studentId);
    if (delAppErr) throw new Error(delAppErr.message);

    return { success: true };
  } catch (error: any) {
    return { success: false, message: error.message };
  }
}

// 🌟 상담 결과 업데이트 로직 (검증 로직 추가 및 재원생 상태·응시구분 태그 보호)
export async function updateCounselingResult(appId: string, studentId: string, result: string, memo: string) {
  const tenantId = await getTenantId();
  if (!tenantId) return { success: false, message: "권한이 없습니다. 다시 로그인해주세요." };

  try {
    const { data: prevApp } = await supabaseAdmin
      .from("admission_application")
      .select("counseling_memo")
      .eq("application_id", appId)
      .maybeSingle();

    const prevTag = parseLeadingPurposeTag(prevApp?.counseling_memo);
    const inputTrimmed = String(memo || "").trim();
    const inputTag = parseLeadingPurposeTag(inputTrimmed);
    let finalMemo = inputTrimmed;
    if (prevTag && !inputTag) {
      finalMemo = finalMemo ? `${prevTag} ${finalMemo}` : prevTag;
    }

    // 💡 .select()를 추가하여 실제 업데이트가 성공적으로 발생했는지 확인합니다.
    const { data: updatedData, error: upAppErr } = await supabaseAdmin
      .from('admission_application')
      .update({ test_result: result, counseling_memo: finalMemo })
      .eq('application_id', appId)
      .select();
      
    if (upAppErr) throw new Error(upAppErr.message);

    // 💡 업데이트된 행이 없다면 appId가 잘못되었거나 매칭되는 데이터가 없는 것입니다.
    if (!updatedData || updatedData.length === 0) {
      throw new Error("업데이트할 대상을 찾지 못했습니다. 올바른 데이터를 선택했는지 확인해주세요.");
    }

    // 💡 '합격' -> '수강 등록'으로 프론트엔드 파이프라인과 일치 (기존 재원생은 이미 '재원'이므로 그대로 유지, 등록 보류 시에도 기존 재원 상태 절대 변경 안 함)
    if (result === '수강 등록') {
      const { data: stuData } = await supabaseAdmin.from('student').select('tenant_id, status').eq('student_id', studentId).single();
      if (stuData && stuData.tenant_id === tenantId && stuData.status !== '재원') {
        const { error: upStErr } = await supabaseAdmin.from('student').update({ status: '재원' }).eq('student_id', studentId);
        if (upStErr) throw new Error(upStErr.message);
      }
    }
    
    // 🌟 [핵심 해결책] DB 업데이트가 성공한 직후, 라우터 캐시를 날려버립니다.
    revalidatePath('/', 'layout');

    return { success: true };
  } catch (error: any) {
    return { success: false, message: error.message };
  }
}

// 🌟 진단평가 배정 후보(신규 대기생 + 재원생[특강합류/과정점프]) 통합 조회 서버 액션 (RLS 우회 및 지점 격리 보장)
export async function loadAdmissionAssignCandidatesAction(
  sessionId: string,
  clientTenantId?: string
) {
  const tenantId = clientTenantId || (await getTenantId());
  if (!tenantId) {
    return {
      success: false,
      message: "소속 지점 정보가 없습니다. 다시 로그인해 주세요.",
      waitingStudents: [] as any[],
      enrolledStudents: [] as any[],
      enrolledClasses: [] as string[],
    };
  }

  try {
    const { data: sessionData } = await supabaseAdmin
      .from("admission_session")
      .select("admission_session_id, tenant_id")
      .eq("admission_session_id", sessionId)
      .maybeSingle();

    if (!sessionData || sessionData.tenant_id !== tenantId) {
      return {
        success: false,
        message: "접근 권한이 없는 진단평가 일정입니다.",
        waitingStudents: [] as any[],
        enrolledStudents: [] as any[],
        enrolledClasses: [] as string[],
      };
    }

    const [
      { data: apps },
      { data: tempStus },
      { data: formalWaitingStus },
      { data: activeEnrolledStus },
    ] = await Promise.all([
      supabaseAdmin
        .from("admission_application")
        .select("student_id")
        .eq("admission_session_id", sessionId),
      supabaseAdmin
        .from("temp_admission_applicants")
        .select("*")
        .neq("status", "배정완료"),
      supabaseAdmin
        .from("student")
        .select("student_id, name, grade, school, phone, created_at, parent(phone)")
        .eq("tenant_id", tenantId)
        .or("status.eq.대기,status.eq.입학테스트")
        .order("created_at", { ascending: true }),
      supabaseAdmin
        .from("student")
        .select(
          "student_id, name, grade, school, phone, created_at, parent(phone), enrollment(status, end_date, class(class_id, name, level_name))"
        )
        .eq("tenant_id", tenantId)
        .eq("status", "재원")
        .order("name", { ascending: true }),
    ]);

    const assignedIdSet = new Set(
      (apps || []).map((a: any) => String(a.student_id)).filter(Boolean)
    );

    const isTestDummyName = (name: any) => String(name || "").includes("테스트");

    const waitingTempList = (tempStus || [])
      .filter((s: any) => !isTestDummyName(s.student_name))
      .map((s: any) => ({
        id: String(s.id),
        rawId: s.id,
        student_name: s.student_name,
        grade: s.grade || "미입력",
        school_name: s.school_name || "",
        contact: s.contact || "번호없음",
        test_date: s.test_date,
        created_at: s.created_at,
        source: "temp" as const,
      }));

    const waitingFormalList = (formalWaitingStus || [])
      .filter(
        (s: any) =>
          !assignedIdSet.has(String(s.student_id)) && !isTestDummyName(s.name)
      )
      .map((s: any) => {
        const pPhone = Array.isArray(s.parent)
          ? s.parent[0]?.phone
          : s.parent?.phone;
        return {
          id: String(s.student_id),
          rawId: s.student_id,
          student_name: s.name,
          grade: s.grade || "미입력",
          school_name: s.school || "",
          contact: pPhone || s.phone || "번호없음",
          test_date: s.created_at,
          created_at: s.created_at,
          source: "student" as const,
        };
      });

    const classNameSet = new Set<string>();
    const enrolledList = (activeEnrolledStus || [])
      .filter(
        (s: any) =>
          !assignedIdSet.has(String(s.student_id)) && !isTestDummyName(s.name)
      )
      .map((s: any) => {
        const pPhone = Array.isArray(s.parent)
          ? s.parent[0]?.phone
          : s.parent?.phone;
        const activeEnrolls = (s.enrollment || []).filter(isActiveEnrollmentRow);
        const classNames: string[] = Array.from(
          new Set(
            activeEnrolls
              .map((e: any) => {
                const cls = Array.isArray(e.class) ? e.class[0] : e.class;
                return String(cls?.name || "").trim();
              })
              .filter(Boolean)
          )
        );
        classNames.forEach((cn) => classNameSet.add(cn));

        const hasSpecialOrNoRegularClass =
          classNames.length === 0 ||
          classNames.every((cn) =>
            /특강|풀업|pull[\s_-]*up|보강|단기/i.test(cn)
          ) ||
          classNames.some((cn) => /풀업|pull[\s_-]*up|특강/i.test(cn));

        const suggestedPurpose: "PULL_UP_JOIN" | "LEVEL_JUMP" =
          hasSpecialOrNoRegularClass ? "PULL_UP_JOIN" : "LEVEL_JUMP";

        return {
          id: String(s.student_id),
          student_name: s.name,
          grade: s.grade || "미입력",
          school_name: s.school || "",
          contact: pPhone || s.phone || "번호없음",
          created_at: s.created_at,
          classNames,
          suggestedPurpose,
          source: "enrolled" as const,
        };
      });

    return {
      success: true,
      waitingStudents: [...waitingTempList, ...waitingFormalList],
      enrolledStudents: enrolledList,
      enrolledClasses: Array.from(classNameSet).sort((a, b) =>
        a.localeCompare(b, "ko")
      ),
    };
  } catch (err: any) {
    console.error("loadAdmissionAssignCandidatesAction 오류:", err);
    return {
      success: false,
      message: err?.message || "배정 대상 명단을 불러오지 못했습니다.",
      waitingStudents: [] as any[],
      enrolledStudents: [] as any[],
      enrolledClasses: [] as string[],
    };
  }
}

// 🌟 신규 대기생 및 재원생(특강 합류 / 과정 점프) 진단평가 회차 배정 서버 액션
export async function assignAdmissionCandidatesAction(params: {
  sessionId: string;
  examId?: string | null;
  tempIds?: (string | number)[];
  waitingStudentIds?: string[];
  enrolledItems?: { studentId: string; purpose: "PULL_UP_JOIN" | "LEVEL_JUMP" }[];
  clientTenantId?: string;
}) {
  const tenantId = params.clientTenantId || (await getTenantId());
  if (!tenantId) {
    return {
      success: false,
      message: "소속 지점 정보가 없습니다. 다시 로그인해 주세요.",
      assignedCount: 0,
    };
  }

  try {
    const {
      sessionId,
      examId = null,
      tempIds = [],
      waitingStudentIds = [],
      enrolledItems = [],
    } = params;

    const { data: sessionData } = await supabaseAdmin
      .from("admission_session")
      .select("admission_session_id, tenant_id, exam_id")
      .eq("admission_session_id", sessionId)
      .maybeSingle();

    if (!sessionData || sessionData.tenant_id !== tenantId) {
      throw new Error("접근 권한이 없는 진단평가 일정입니다.");
    }

    const effectiveExamId =
      examId && examId !== "null" && examId !== ""
        ? examId
        : sessionData.exam_id || null;

    const { data: existingApps } = await supabaseAdmin
      .from("admission_application")
      .select("student_id")
      .eq("admission_session_id", sessionId);
    const alreadyAssignedSet = new Set(
      (existingApps || []).map((a: any) => String(a.student_id))
    );

    const ensureExamAssignment = async (studentId: string) => {
      if (!effectiveExamId) return;
      const { data: existingAsg } = await supabaseAdmin
        .from("exam_assignment")
        .select("assignment_id")
        .eq("student_id", studentId)
        .eq("admission_session_id", sessionId)
        .limit(1);
      if (existingAsg && existingAsg.length > 0) return;

      const { error: insErr } = await supabaseAdmin.from("exam_assignment").insert({
        student_id: studentId,
        admission_session_id: sessionId,
        exam_id: effectiveExamId,
        status: "미응시",
        tenant_id: tenantId,
      });
      if (insErr) throw new Error(`시험지 연결 실패: ${insErr.message}`);
    };

    const insertApplicationSafe = async (
      studentId: string,
      counselingMemo?: string | null
    ) => {
      if (alreadyAssignedSet.has(String(studentId))) return false;
      const basePayload: Record<string, any> = {
        admission_session_id: sessionId,
        student_id: studentId,
        application_status: "예약완료",
      };
      if (counselingMemo) {
        basePayload.counseling_memo = counselingMemo;
      }

      const { error } = await supabaseAdmin
        .from("admission_application")
        .insert(basePayload);
      if (error) {
        // application_status 컬럼 미사용 스키마 호환 폴백
        const fallbackPayload: Record<string, any> = {
          admission_session_id: sessionId,
          student_id: studentId,
          status: "예약완료",
        };
        if (counselingMemo) fallbackPayload.counseling_memo = counselingMemo;
        const { error: fbErr } = await supabaseAdmin
          .from("admission_application")
          .insert(fallbackPayload);
        if (fbErr) throw new Error(`지원자 등록 실패: ${error.message}`);
      }
      alreadyAssignedSet.add(String(studentId));
      return true;
    };

    let assignedCount = 0;

    // 1) 폼 제출 대기생(temp_admission_applicants) 신규 학생 생성 및 배정
    if (tempIds.length > 0) {
      const { data: tempStudents, error: tempErr } = await supabaseAdmin
        .from("temp_admission_applicants")
        .select("*")
        .in("id", tempIds);
      if (tempErr) throw new Error("폼 제출 대기생 정보를 불러올 수 없습니다.");

      for (const temp of tempStudents || []) {
        const rawPhone = temp.contact ? formatPhone(temp.contact) : null;
        let parentId = null;

        if (rawPhone) {
          const { data: existParent } = await supabaseAdmin
            .from("parent")
            .select("parent_id")
            .in("phone", phoneVariants(rawPhone))
            .limit(1)
            .maybeSingle();
          if (existParent) {
            parentId = existParent.parent_id;
          } else {
            const { data: newParent } = await supabaseAdmin
              .from("parent")
              .insert({ phone: rawPhone, name: `${temp.student_name} 학부모` })
              .select()
              .single();
            if (newParent) parentId = newParent.parent_id;
          }
        }

        const { data: newStudent, error: sErr } = await supabaseAdmin
          .from("student")
          .insert({
            name: temp.student_name,
            grade: normalizeGrade(temp.grade, temp.school_name) || "미입력",
            school: temp.school_name,
            parent_id: parentId,
            status: "입학테스트",
            tenant_id: tenantId,
          })
          .select()
          .single();

        if (sErr || !newStudent) {
          throw new Error(`[${temp.student_name}] 학생 생성 실패: ${sErr?.message}`);
        }

        const newStudentId = String(newStudent.student_id);
        await insertApplicationSafe(newStudentId, null);
        await ensureExamAssignment(newStudentId);
        await supabaseAdmin
          .from("temp_admission_applicants")
          .update({ status: "배정완료" })
          .eq("id", temp.id);
        assignedCount++;
      }
    }

    // 2) 정식 등록 대기생(status = 대기 / 입학테스트) 배정
    for (const rawSId of waitingStudentIds) {
      const sId = String(rawSId || "").trim();
      if (!sId) continue;
      const inserted = await insertApplicationSafe(sId, null);
      if (inserted) {
        await ensureExamAssignment(sId);
        assignedCount++;
      }
    }

    // 3) 재원생(특강 -> 정규 합류 / 과정 점프) 배정 (기존 재원 상태 보존)
    if (enrolledItems.length > 0) {
      const enrolledIds = enrolledItems
        .map((it) => String(it.studentId || "").trim())
        .filter(Boolean);
      const { data: verifiedStus } = await supabaseAdmin
        .from("student")
        .select("student_id")
        .eq("tenant_id", tenantId)
        .in("student_id", enrolledIds);
      const verifiedSet = new Set(
        (verifiedStus || []).map((s: any) => String(s.student_id))
      );

      for (const item of enrolledItems) {
        const sId = String(item.studentId || "").trim();
        if (!sId || !verifiedSet.has(sId)) continue;
        const tag =
          item.purpose === "LEVEL_JUMP" ? "[과정점프]" : "[특강합류]";
        const inserted = await insertApplicationSafe(sId, tag);
        if (inserted) {
          await ensureExamAssignment(sId);
          assignedCount++;
        }
      }
    }

    revalidatePath("/admission");
    return { success: true, assignedCount };
  } catch (err: any) {
    console.error("assignAdmissionCandidatesAction 오류:", err);
    return {
      success: false,
      message: err?.message || "진단평가 배정 중 오류가 발생했습니다.",
      assignedCount: 0,
    };
  }
}

// 🌟 프론트엔드에서 넘겨준 파라미터(clientTenantId)를 처리
export async function forceAssignExamAction(studentId: string, sessionId: string, examId: string, clientTenantId?: string) {
  const tenantId = clientTenantId || await getTenantId();
  if (!tenantId) return { success: false, message: "권한이 없습니다. 다시 로그인해주세요." };

  try {
    const { data: sessionData } = await supabaseAdmin.from('admission_session').select('tenant_id').eq('admission_session_id', sessionId).single();
    if (!sessionData || sessionData.tenant_id !== tenantId) throw new Error("권한이 없습니다.");

    const { data: existing, error: fetchErr } = await supabaseAdmin.from('exam_assignment').select('assignment_id').eq('student_id', studentId).eq('exam_id', examId);
    if (fetchErr) throw new Error(fetchErr.message);

    if (existing && existing.length > 0) {
      const { error: upErr } = await supabaseAdmin.from('exam_assignment').update({ admission_session_id: sessionId }).eq('assignment_id', existing[0].assignment_id);
      if (upErr) throw new Error(upErr.message);
    } else {
      // 💡 [중요] 새로 시험지를 매핑(Insert)할 때 tenant_id 필수 추가
      const { error: insErr } = await supabaseAdmin.from('exam_assignment').insert([{ 
        student_id: studentId, 
        admission_session_id: sessionId, 
        exam_id: examId, 
        status: '미응시',
        tenant_id: tenantId 
      }]);
      if (insErr) throw new Error(insErr.message);
    }
    return { success: true };
  } catch (error: any) {
    return { success: false, message: error.message };
  }
}