// src/app/actions/examActions.ts
"use server";

import { createClient } from "@supabase/supabase-js";
import { normalizeMasterCategoryRow } from "@/lib/normalize";
import { resolveServerTenantId } from "@/lib/serverTenant";
import { canShareAcrossTenants, isPersonalPrintExam, isSuperAdminInstructor } from "@/lib/examOwnership";
import { isCallerSuperAdmin, isExamReadOnlyForCaller } from "@/lib/examOwnershipServer";
import {
  getAcademyTermBucket,
  getExamLineage,
  isAssignmentFinishedStatus,
  isWithinRecentMonths,
  mergeLineageIntoLayoutSettings,
} from "@/lib/examLineage";

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL || "",
  process.env.SUPABASE_SERVICE_ROLE_KEY || ""
);

async function trySyncExamLineageColumns(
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
    // 정규 컬럼 DDL 실행 전 환경에서도 layout_settings.lineage로 100% 동작하도록 무시
  }
}

// 🌟 쿠키(`logica_tenant_id`) 우선 조회 + 쿠키 만료 시 로그인 세션 토큰(`sb-access-token`)으로 DB 자동 복구
async function getTenantId(clientTenantId?: string) {
  return resolveServerTenantId(clientTenantId);
}

function parseGradeFromCodeOrText(taxIdRaw: string, fallbackText: string = ""): string {
  const taxId = String(taxIdRaw || "").trim().toUpperCase();
  if (taxId.length >= 3) {
    const schoolType = taxId[0];
    const grade = taxId[1];
    const semester = taxId[2];
    let schoolName = "";
    if (schoolType === "E") schoolName = "초등";
    else if (schoolType === "M") schoolName = "중등";
    else if (schoolType === "H") schoolName = "고등";
    if (schoolName && !isNaN(Number(grade)) && !isNaN(Number(semester))) {
      return `${schoolName} ${grade}-${semester}`;
    }
  }
  const s = String(fallbackText || "");
  const mMid = s.match(/중(?:등)?\s*([1-3]-[1-2])/);
  if (mMid) return `중등 ${mMid[1]}`;
  const mMidCompact = s.match(/중(?:등)?\s*([1-3])([1-2])(?:[^0-9]|$)/);
  if (mMidCompact) return `중등 ${mMidCompact[1]}-${mMidCompact[2]}`;
  const mMid7 = s.match(/(?:^|[^0-9])7-([1-2])(?:[^0-9]|$)/);
  if (mMid7) return `중등 1-${mMid7[1]}`;
  const mElem = s.match(/(?:초(?:등)?\s*)?([1-6]-[1-2])/);
  if (mElem) return `초등 ${mElem[1]}`;
  const mLevelCompact = s.match(/(?:^|[^0-9A-Za-z])(?:[UMATHumath]|초(?:등)?)\s*([1-6])([1-2])(?:[^0-9]|$)/);
  if (mLevelCompact) return `초등 ${mLevelCompact[1]}-${mLevelCompact[2]}`;
  return "";
}

const EXAM_PAGE_SIZE = 1000;

async function fetchAllTenantExamsPaged(tenantId: string, selectCols: string): Promise<any[]> {
  const allRows: any[] = [];
  const seenIds = new Set<string>();
  let from = 0;

  while (true) {
    const { data, error } = await supabaseAdmin
      .from("exam_master")
      .select(selectCols)
      .eq("tenant_id", tenantId)
      .order("created_at", { ascending: false })
      .order("exam_id", { ascending: false })
      .range(from, from + EXAM_PAGE_SIZE - 1);

    if (error) throw error;
    if (!data || data.length === 0) break;

    for (const row of data as any[]) {
      const eid = String(row?.exam_id ?? "");
      if (eid && seenIds.has(eid)) continue;
      if (eid) seenIds.add(eid);
      allRows.push(row);
    }

    if (data.length < EXAM_PAGE_SIZE) break;
    from += EXAM_PAGE_SIZE;
  }

  return allRows;
}

/** 다른 지점의 최고관리자가 만든 문제지 (열람용). 학생 배부 정보와 개인 프린트는 넣지 않는다 */
async function fetchSuperAdminSharedExams(tenantId: string): Promise<any[]> {
  const { data: staff, error: staffErr } = await supabaseAdmin
    .from("instructor")
    .select("instructor_id, role, position")
    .or("role.ilike.SUPER_ADMIN,position.ilike.%최고관리자%,position.ilike.%대장%");
  if (staffErr) throw staffErr;
  const ownerIds = (staff || []).filter(isSuperAdminInstructor).map((s: any) => s.instructor_id);
  if (ownerIds.length === 0) return [];

  const rows: any[] = [];
  for (let from = 0; ; from += EXAM_PAGE_SIZE) {
    const { data, error } = await supabaseAdmin
      .from("exam_master")
      .select("*, instructor(name, role, position)")
      .in("instructor_id", ownerIds)
      .or(`tenant_id.is.null,tenant_id.neq.${tenantId}`)
      .order("created_at", { ascending: false })
      .order("exam_id", { ascending: false })
      .range(from, from + EXAM_PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < EXAM_PAGE_SIZE) break;
  }

  return rows
    .filter((ex) => canShareAcrossTenants(ex) && !getExamLineage(ex).isArchived)
    .map((ex) => {
      const lin = getExamLineage(ex);
      return {
        ...ex,
        exam_assignment: [],
        _sharedFromOtherTenant: true,
        _lineage: {
          ...lin,
          versionCount: 1,
          maxVersionNo: lin.versionNo,
          directAssignCount: 0,
          lineageTotalAssignCount: 0,
          lineageRecentAssignCount: 0,
          lineagePastUnfinishedCount: 0,
        },
      };
    });
}

/** 문제지를 열 때 열람 전용인지 확인 */
export async function getExamAccessAction(examId: string, clientTenantId?: string) {
  try {
    const readOnly = await isExamReadOnlyForCaller(supabaseAdmin, examId);
    if (!readOnly) return { readOnly: false, isOtherTenant: false };
    const [tenantId, { data }] = await Promise.all([
      getTenantId(clientTenantId),
      supabaseAdmin.from("exam_master").select("tenant_id").eq("exam_id", examId).maybeSingle(),
    ]);
    return { readOnly: true, isOtherTenant: !tenantId || data?.tenant_id !== tenantId };
  } catch (err) {
    // 화면 표시용 확인이라 실패해도 열람은 막지 않는다. 저장은 서버에서 다시 검사한다.
    console.error("문제지 권한 확인 에러:", err);
    return { readOnly: false, isOtherTenant: false };
  }
}

export async function getExamsAction(clientTenantId?: string) {
  const tenantId = await getTenantId(clientTenantId);
  if (!tenantId) return { success: false, message: "소속 지점 정보(쿠키)가 없어 문제지를 불러올 수 없습니다.", data: [] };

  try {
    // 🌟 PostgREST 기본 1,000건 상한 우회: 1,000건 단위 페이지네이션으로 지점 전체 문제지 누락 없이 조회
    const exams = await fetchAllTenantExamsPaged(
      tenantId,
      "*, exam_assignment(assignment_id, status, created_at), instructor(name, role, position)"
    );

    // 🌟 최근 60개 시험지에 대해 exam_item 중복 복사 행(동일 question_id) 자동 치유 및 total_questions 실문항 수 동기화
    const recentExams = exams.slice(0, 60);
    if (recentExams.length > 0) {
      try {
        const recentExamIds = recentExams.map((e: any) => e.exam_id).filter(Boolean);
        const { data: recentItems } = await supabaseAdmin
          .from("exam_item")
          .select("exam_id, exam_item_id, question_id, sort_order")
          .in("exam_id", recentExamIds)
          .order("sort_order", { ascending: true })
          .order("exam_item_id", { ascending: true });

        if (Array.isArray(recentItems) && recentItems.length > 0) {
          const groupedByExam = new Map<string, any[]>();
          recentItems.forEach((row: any) => {
            const eid = String(row.exam_id);
            if (!groupedByExam.has(eid)) groupedByExam.set(eid, []);
            groupedByExam.get(eid)!.push(row);
          });

          const duplicateItemIdsToDelete: any[] = [];
          const masterCountUpdates: Promise<any>[] = [];

          recentExams.forEach((exam: any) => {
            const eid = String(exam.exam_id);
            const rows = groupedByExam.get(eid);
            if (!rows || rows.length === 0) return;

            const seenQIds = new Set<string>();
            let uniqueCount = 0;
            rows.forEach((r: any) => {
              const qKey = String(r.question_id ?? "").trim().replace(/_added_\d+$/, "");
              if (!qKey || qKey === "null" || qKey === "undefined") {
                if (r.exam_item_id != null) duplicateItemIdsToDelete.push(r.exam_item_id);
                return;
              }
              if (seenQIds.has(qKey)) {
                if (r.exam_item_id != null) duplicateItemIdsToDelete.push(r.exam_item_id);
                return;
              }
              seenQIds.add(qKey);
              uniqueCount++;
            });

            if (uniqueCount > 0 && Number(exam.total_questions) !== uniqueCount) {
              exam.total_questions = uniqueCount;
              masterCountUpdates.push(
                Promise.resolve(
                  supabaseAdmin
                    .from("exam_master")
                    .update({ total_questions: uniqueCount })
                    .eq("exam_id", exam.exam_id)
                ).catch(() => {})
              );
            }
          });

          if (duplicateItemIdsToDelete.length > 0) {
            for (let i = 0; i < duplicateItemIdsToDelete.length; i += 150) {
              await supabaseAdmin
                .from("exam_item")
                .delete()
                .in("exam_item_id", duplicateItemIdsToDelete.slice(i, i + 150));
            }
          }
          if (masterCountUpdates.length > 0) {
            await Promise.all(masterCountUpdates);
          }
        }
      } catch (healErr) {
        console.error("문제지 중복 문항/문항수 자동 보정 중 경고:", healErr);
      }
    }

    // 🌟 최근 30개 이내 시험지 중 문항이 있으면서 아직 단원 범위(scope_start)가 백필되지 않은 시험지만 가볍게 보완
    // (이미 '-' 등으로 확인 완료된 시험지는 재조회하지 않아 문제지가 수천 개 쌓여도 초기 로딩 속도 유지)
    const needsEnrichExams = exams.slice(0, 30).filter(
      (e: any) =>
        (e.total_questions || 0) > 0 &&
        e.scope_start !== "-" &&
        (!e.major_grade ||
          e.major_grade === "공통 과정" ||
          !e.scope_start ||
          e.scope_start === "분류 없음" ||
          e.scope_start === "유형 분류 없음" ||
          e.scope_start === "전 범위")
    );

    if (needsEnrichExams.length > 0) {
      try {
        const targetExamIds = needsEnrichExams.map((e: any) => e.exam_id).filter(Boolean);
        let allExamItems: any[] = [];
        for (let i = 0; i < targetExamIds.length; i += 100) {
          const chunk = targetExamIds.slice(i, i + 100);
          const { data: eItems } = await supabaseAdmin
            .from("exam_item")
            .select("exam_id, question_id, sort_order, question_db(taxonomy_id, item_id, taxonomy_name, pdf_source, source_book_name, book_name)")
            .in("exam_id", chunk);
          if (eItems) allExamItems = allExamItems.concat(eItems);
        }

        const rawTaxIdsSet = new Set<string>();
        allExamItems.forEach((it: any) => {
          const q = Array.isArray(it.question_db) ? it.question_db[0] : it.question_db;
          if (!q) return;
          const tid = String(q.taxonomy_id || q.item_id || "").trim().toUpperCase();
          if (tid && tid !== "NULL" && tid !== "UNDEFINED" && tid !== "미분류") {
            rawTaxIdsSet.add(tid);
          }
        });

        const rawTaxIds = Array.from(rawTaxIdsSet);
        const catIdByTaxId = new Map<string, string>();
        const catIdsToFetch = new Set<string>();

        for (let i = 0; i < rawTaxIds.length; i += 150) {
          const chunk = rawTaxIds.slice(i, i + 150);
          const { data: mItems } = await supabaseAdmin
            .from("master_item")
            .select("item_id, category_id")
            .in("item_id", chunk);
          if (mItems) {
            mItems.forEach((row: any) => {
              const iId = String(row.item_id || "").trim().toUpperCase();
              if (row.category_id) {
                const cId = String(row.category_id || "").trim().toUpperCase();
                catIdByTaxId.set(iId, cId);
                catIdsToFetch.add(cId);
              }
            });
          }
          chunk.forEach((tid) => {
            if (!catIdByTaxId.has(tid)) {
              const parts = tid.split("-");
              if (parts.length >= 6) {
                const parentCat = parts.slice(0, -1).join("-");
                catIdByTaxId.set(tid, parentCat);
                catIdsToFetch.add(parentCat);
              }
              catIdsToFetch.add(tid);
            }
          });
        }

        const catIdsArr = Array.from(catIdsToFetch);
        const catMap = new Map<string, any>();
        for (let i = 0; i < catIdsArr.length; i += 150) {
          const chunk = catIdsArr.slice(i, i + 150);
          const { data: mCats } = await supabaseAdmin
            .from("master_category")
            .select("category_id, depth1, depth2, depth3, depth4, depth5, depth6, depth7")
            .in("category_id", chunk);
          if (mCats) {
            mCats.forEach((rawC: any) => {
              const c = normalizeMasterCategoryRow(rawC);
              catMap.set(String(c.category_id || "").trim().toUpperCase(), c);
            });
          }
        }

        const itemsByExamId = new Map<string, any[]>();
        allExamItems.forEach((it: any) => {
          const eid = String(it.exam_id);
          if (!itemsByExamId.has(eid)) itemsByExamId.set(eid, []);
          itemsByExamId.get(eid)!.push(it);
        });

        const dbUpdates: Promise<any>[] = [];

        needsEnrichExams.forEach((exam: any) => {
          const eid = String(exam.exam_id);
          const eItems = itemsByExamId.get(eid) || [];
          const qRows = eItems
            .map((it: any) => (Array.isArray(it.question_db) ? it.question_db[0] : it.question_db))
            .filter(Boolean);

          const gradeCount: Record<string, number> = {};
          const taxWithD6: { taxKey: string; d6: string }[] = [];

          qRows.forEach((q: any) => {
            const tid = String(q.taxonomy_id || q.item_id || "").trim().toUpperCase();
            const cId = (tid && catIdByTaxId.get(tid)) || tid;
            const cat = (cId && catMap.get(cId)) || (tid && catMap.get(tid)) || null;

            let gStr = parseGradeFromCodeOrText(
              tid,
              `${cat?.depth2 || ""} ${cat?.depth3 || ""} ${q.taxonomy_name || ""} ${q.source_book_name || ""} ${q.book_name || ""} ${q.pdf_source || ""}`
            );
            if (gStr) {
              gradeCount[gStr] = (gradeCount[gStr] || 0) + 1;
            }

            let d6 = cat?.depth6 || cat?.depth5 || "";
            if (!d6 && q.taxonomy_name) {
              const parts = String(q.taxonomy_name)
                .split(">")
                .map((p: string) => p.trim())
                .filter(Boolean);
              if (parts.length >= 6) d6 = parts[5];
              else if (parts.length > 0) d6 = parts[parts.length - 1];
            }

            if (d6 && d6 !== "분류 없음" && d6 !== "유형 분류 없음") {
              taxWithD6.push({
                taxKey: tid || String(q.taxonomy_name || ""),
                d6,
              });
            }
          });

          let computedGrade = "";
          let maxCnt = 0;
          for (const [gr, cnt] of Object.entries(gradeCount)) {
            if (cnt > maxCnt) {
              maxCnt = cnt;
              computedGrade = gr;
            }
          }
          if (!computedGrade) {
            computedGrade = parseGradeFromCodeOrText(
              "",
              `${exam.sub_title || ""} ${exam.title || ""} ${exam.target_grade || ""}`
            );
          }

          let computedScopeStart = "";
          let computedScopeEnd = "";
          if (taxWithD6.length > 0) {
            taxWithD6.sort((a, b) => a.taxKey.localeCompare(b.taxKey, "ko", { numeric: true }));
            computedScopeStart = taxWithD6[0].d6;
            computedScopeEnd = taxWithD6[taxWithD6.length - 1].d6;
          }

          const patch: Record<string, any> = {};
          if (computedGrade && (!exam.major_grade || exam.major_grade === "공통 과정")) {
            exam.major_grade = computedGrade;
            patch.major_grade = computedGrade;
          }
          if (
            !exam.scope_start ||
            exam.scope_start === "분류 없음" ||
            exam.scope_start === "유형 분류 없음" ||
            exam.scope_start === "전 범위"
          ) {
            if (computedScopeStart) {
              exam.scope_start = computedScopeStart;
              exam.scope_end = computedScopeEnd || computedScopeStart;
              patch.scope_start = exam.scope_start;
              patch.scope_end = exam.scope_end;
            } else {
              // 미분류 문항만 있는 시험지는 매번 재조회하지 않도록 '-' 마커 저장
              exam.scope_start = "-";
              patch.scope_start = "-";
            }
          }

          if (Object.keys(patch).length > 0 && dbUpdates.length < 150) {
            dbUpdates.push(
              Promise.resolve(
                supabaseAdmin
                  .from("exam_master")
                  .update(patch)
                  .eq("exam_id", exam.exam_id)
              ).catch(() => {})
            );
          }
        });

        if (dbUpdates.length > 0) {
          await Promise.all(dbUpdates);
        }
      } catch (enrichErr) {
        console.error("문제지 범위/학년 자동 보완 중 경고:", enrichErr);
      }
    }

    // 🌟 시험지 버전 계보(Lineage) 집계 및 고아 아카이브 자동 복구
    const now = new Date();
    const lineageGroups = new Map<string, any[]>();
    exams.forEach((exam: any) => {
      const lin = getExamLineage(exam);
      const rootKey = lin.rootExamId || String(exam.exam_id);
      if (!lineageGroups.has(rootKey)) lineageGroups.set(rootKey, []);
      lineageGroups.get(rootKey)!.push(exam);
    });

    const orphanUnarchiveUpdates: Promise<any>[] = [];
    lineageGroups.forEach((groupExams, rootKey) => {
      const hasActive = groupExams.some((ex) => !getExamLineage(ex).isArchived);
      if (!hasActive && groupExams.length > 0) {
        // 계보 내 모든 버전이 보관 상태인 경우 최신 버전 1개를 자동 활성 복구하여 목록 증발 방지
        const sorted = [...groupExams].sort((a, b) => {
          const va = getExamLineage(a).versionNo;
          const vb = getExamLineage(b).versionNo;
          if (vb !== va) return vb - va;
          return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
        });
        const latest = sorted[0];
        const latestLin = getExamLineage(latest);
        const restoredLayout = mergeLineageIntoLayoutSettings(latest.layout_settings, {
          rootExamId: rootKey,
          versionNo: latestLin.versionNo,
          isArchived: false,
          archivedAt: null,
          replacedByExamId: null,
        });
        latest.layout_settings = restoredLayout;
        latest.is_archived = false;
        orphanUnarchiveUpdates.push(
          Promise.resolve(
            supabaseAdmin
              .from("exam_master")
              .update({ layout_settings: restoredLayout })
              .eq("exam_id", latest.exam_id)
          ).catch(() => {}),
          trySyncExamLineageColumns(String(latest.exam_id), {
            rootExamId: rootKey,
            versionNo: latestLin.versionNo,
            isArchived: false,
            archivedAt: null,
          })
        );
      }
    });
    if (orphanUnarchiveUpdates.length > 0) {
      await Promise.all(orphanUnarchiveUpdates);
    }

    lineageGroups.forEach((groupExams, rootKey) => {
      let lineageTotalAssignCount = 0;
      let lineageRecentAssignCount = 0;
      let lineagePastUnfinishedCount = 0;
      let maxVersionNo = 1;

      groupExams.forEach((ex) => {
        const lin = getExamLineage(ex);
        if (lin.versionNo > maxVersionNo) maxVersionNo = lin.versionNo;
        const assigns = Array.isArray(ex.exam_assignment) ? ex.exam_assignment : [];
        lineageTotalAssignCount += assigns.length;
        assigns.forEach((a: any) => {
          const recent = isWithinRecentMonths(a?.created_at, 3, now);
          if (recent) {
            lineageRecentAssignCount++;
          } else if (!isAssignmentFinishedStatus(a?.status)) {
            lineagePastUnfinishedCount++;
          }
        });
      });

      groupExams.forEach((ex) => {
        const lin = getExamLineage(ex);
        const directAssigns = Array.isArray(ex.exam_assignment) ? ex.exam_assignment : [];
        ex._lineage = {
          rootExamId: rootKey,
          versionNo: lin.versionNo,
          isArchived: lin.isArchived,
          archivedAt: lin.archivedAt,
          previousExamId: lin.previousExamId,
          replacedByExamId: lin.replacedByExamId,
          versionCount: groupExams.length,
          maxVersionNo,
          directAssignCount: directAssigns.length,
          lineageTotalAssignCount,
          lineageRecentAssignCount,
          lineagePastUnfinishedCount,
        };
      });
    });

    // 최고관리자가 만든 문제지는 다른 지점 것도 함께 보여준다 (실패해도 내 지점 목록은 그대로 표시)
    let sharedExams: any[] = [];
    try {
      sharedExams = await fetchSuperAdminSharedExams(tenantId);
    } catch (err) {
      console.error("최고관리자 문제지 조회 에러:", err);
    }

    const callerIsSuperAdmin = await isCallerSuperAdmin(supabaseAdmin);
    const allExams = [...exams, ...sharedExams];
    allExams.forEach((ex: any) => {
      const owner = Array.isArray(ex.instructor) ? ex.instructor[0] : ex.instructor;
      ex._readOnly = !callerIsSuperAdmin && isSuperAdminInstructor(owner) && !isPersonalPrintExam(ex);
    });
    if (sharedExams.length > 0) {
      allExams.sort((a: any, b: any) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
    }

    return { success: true, data: allExams };
  } catch (err: any) {
    console.error("문제지 조회 에러:", err);
    return { success: false, message: "문제지 목록을 불러오지 못했습니다.", data: [] };
  }
}

export async function getExamLineageAssignmentsAction(
  examId: string,
  clientTenantId?: string
) {
  const tenantId = await getTenantId(clientTenantId);
  if (!tenantId) {
    return {
      success: false,
      message: "소속 지점 정보가 없어 출제 현황을 불러올 수 없습니다.",
      examType: "시험",
      title: "",
      currentVersionNo: 1,
      hasMultipleVersions: false,
      versions: [] as any[],
      assignments: [] as any[],
      termBuckets: [] as any[],
    };
  }

  try {
    const { data: targetExam, error: targetErr } = await supabaseAdmin
      .from("exam_master")
      .select("exam_id, title, sub_title, exam_type, total_questions, created_at, layout_settings")
      .eq("exam_id", examId)
      .eq("tenant_id", tenantId)
      .maybeSingle();

    if (targetErr) throw targetErr;
    if (!targetExam) {
      return {
        success: false,
        message: "존재하지 않거나 접근 권한이 없는 문제지입니다.",
        examType: "시험",
        title: "",
        currentVersionNo: 1,
        hasMultipleVersions: false,
        versions: [] as any[],
        assignments: [] as any[],
        termBuckets: [] as any[],
      };
    }

    const targetLineage = getExamLineage(targetExam);
    const rootExamId = targetLineage.rootExamId || String(targetExam.exam_id);

    const allTenantExams = await fetchAllTenantExamsPaged(
      tenantId,
      "exam_id, title, sub_title, exam_type, total_questions, created_at, layout_settings"
    );

    const matchedExams = (allTenantExams || []).filter((ex: any) => {
      if (String(ex.exam_id) === String(examId)) return true;
      const lin = getExamLineage(ex);
      return lin.rootExamId === rootExamId;
    });

    if (!matchedExams.some((ex: any) => String(ex.exam_id) === String(targetExam.exam_id))) {
      matchedExams.push(targetExam);
    }

    const sortedVersions = [...matchedExams].sort((a, b) => {
      const va = getExamLineage(a).versionNo;
      const vb = getExamLineage(b).versionNo;
      if (vb !== va) return vb - va;
      return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
    });

    const versionMap = new Map<
      string,
      {
        examId: string;
        title: string;
        examType: string;
        totalQuestions: number;
        createdAt: string;
        versionNo: number;
        isArchived: boolean;
      }
    >();

    const versions = sortedVersions.map((ex: any) => {
      const lin = getExamLineage(ex);
      const meta = {
        examId: String(ex.exam_id),
        title: ex.title || "",
        examType: ex.exam_type || targetExam.exam_type || "시험",
        totalQuestions: Number(ex.total_questions || 0),
        createdAt: ex.created_at || "",
        versionNo: lin.versionNo,
        isArchived: lin.isArchived,
      };
      versionMap.set(meta.examId, meta);
      return meta;
    });

    const lineageExamIds = versions.map((v) => v.examId);

    const rawAssignments: any[] = [];
    for (let from = 0; ; from += EXAM_PAGE_SIZE) {
      const { data: assignPage, error: assignErr } = await supabaseAdmin
        .from("exam_assignment")
        .select(
          "assignment_id, exam_id, student_id, class_id, status, total_score, created_at, student(name, grade, status), class(name)"
        )
        .in("exam_id", lineageExamIds)
        .order("created_at", { ascending: false })
        .order("assignment_id", { ascending: false })
        .range(from, from + EXAM_PAGE_SIZE - 1);

      if (assignErr) throw assignErr;
      if (!assignPage || assignPage.length === 0) break;
      rawAssignments.push(...assignPage);
      if (assignPage.length < EXAM_PAGE_SIZE) break;
    }

    const now = new Date();
    const termBucketMap = new Map<
      string,
      { key: string; label: string; sortOrder: number; count: number }
    >();

    const enrichedAssignments = (rawAssignments || []).map((a: any) => {
      const vMeta = versionMap.get(String(a.exam_id));
      const recent = isWithinRecentMonths(a.created_at, 3, now);
      const term = getAcademyTermBucket(a.created_at);

      if (!termBucketMap.has(term.key)) {
        termBucketMap.set(term.key, {
          key: term.key,
          label: term.label,
          sortOrder: term.sortOrder,
          count: 0,
        });
      }
      termBucketMap.get(term.key)!.count += 1;

      return {
        ...a,
        versionNo: vMeta?.versionNo || 1,
        isArchivedVersion: Boolean(vMeta?.isArchived),
        isCurrentExamRow: String(a.exam_id) === String(examId),
        examTitle: vMeta?.title || targetExam.title || "",
        examType: vMeta?.examType || targetExam.exam_type || "시험",
        isRecent3M: recent,
        termKey: term.key,
        termLabel: term.label,
        termSortOrder: term.sortOrder,
      };
    });

    const termBuckets = Array.from(termBucketMap.values()).sort(
      (a, b) => b.sortOrder - a.sortOrder
    );

    return {
      success: true,
      examType: targetExam.exam_type || "시험",
      title: targetExam.title || "",
      currentVersionNo: targetLineage.versionNo,
      hasMultipleVersions: versions.length > 1,
      versions,
      assignments: enrichedAssignments,
      termBuckets,
    };
  } catch (err: any) {
    console.error("출제 계보 현황 조회 에러:", err);
    return {
      success: false,
      message: err?.message || "출제 현황을 불러오지 못했습니다.",
      examType: "시험",
      title: "",
      currentVersionNo: 1,
      hasMultipleVersions: false,
      versions: [] as any[],
      assignments: [] as any[],
      termBuckets: [] as any[],
    };
  }
}

export async function deleteExamAction(examId: string, clientTenantId?: string) {
  const tenantId = await getTenantId(clientTenantId);
  if (!tenantId) return { success: false, message: "삭제 권한이 없습니다." };

  try {
    // 🌟 [보안] 해커가 남의 지점 시험지를 지우는 것을 방지
    const { data: targetExam } = await supabaseAdmin
      .from("exam_master")
      .select("exam_id, layout_settings")
      .eq("exam_id", examId)
      .eq("tenant_id", tenantId) // 👈 내 지점 시험지가 맞는지 먼저 검증!
      .maybeSingle();

    if (!targetExam) return { success: false, message: "삭제 권한이 없거나 존재하지 않는 문제지입니다." };
    if (await isExamReadOnlyForCaller(supabaseAdmin, examId)) {
      return { success: false, message: "최고관리자가 만든 문제지는 삭제할 수 없습니다." };
    }

    const { data: assignments, error: checkError } = await supabaseAdmin
      .from("exam_assignment")
      .select("assignment_id")
      .eq("exam_id", examId);

    if (checkError) throw checkError;
    if (assignments && assignments.length > 0) {
      return { success: false, message: "🚨 이 문제지는 아직 학생에게 출제된 기록이 남아있어 삭제할 수 없습니다." };
    }

    const targetLineage = getExamLineage(targetExam);

    await supabaseAdmin.from("exam_item").delete().eq("exam_id", examId);
    await supabaseAdmin.from("exam_master").delete().eq("exam_id", examId);

    // 🌟 미출제 최신 개정판(예: v2)을 삭제한 경우, 보관 처리되어 있던 직전 버전(예: v1)을 자동 활성 복원
    if (!targetLineage.isArchived && targetLineage.rootExamId) {
      const remainingExams = await fetchAllTenantExamsPaged(
        tenantId,
        "exam_id, created_at, layout_settings"
      );

      const siblings = (remainingExams || []).filter(
        (ex: any) => getExamLineage(ex).rootExamId === targetLineage.rootExamId
      );
      const hasActiveSibling = siblings.some((ex: any) => !getExamLineage(ex).isArchived);

      if (siblings.length > 0 && !hasActiveSibling) {
        siblings.sort((a: any, b: any) => {
          const va = getExamLineage(a).versionNo;
          const vb = getExamLineage(b).versionNo;
          if (vb !== va) return vb - va;
          return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
        });
        const prevToRestore = siblings[0];
        const prevLin = getExamLineage(prevToRestore);
        const restoredLayout = mergeLineageIntoLayoutSettings(prevToRestore.layout_settings, {
          rootExamId: targetLineage.rootExamId,
          versionNo: prevLin.versionNo,
          isArchived: false,
          archivedAt: null,
          replacedByExamId: null,
        });
        await supabaseAdmin
          .from("exam_master")
          .update({ layout_settings: restoredLayout })
          .eq("exam_id", prevToRestore.exam_id);
        await trySyncExamLineageColumns(String(prevToRestore.exam_id), {
          rootExamId: targetLineage.rootExamId,
          versionNo: prevLin.versionNo,
          isArchived: false,
          archivedAt: null,
        });

        return {
          success: true,
          message: `✅ 미출제 개정판이 삭제되어 이전 버전(v${prevLin.versionNo}) 문제지가 보관함으로 복원되었습니다.`,
        };
      }
    }

    return { success: true, message: "✅ 문제지가 성공적으로 삭제되었습니다." };
  } catch (err: any) {
    console.error("문제지 삭제 에러:", err);
    return { success: false, message: "서버 통신 중 오류가 발생하여 삭제하지 못했습니다." };
  }
}
