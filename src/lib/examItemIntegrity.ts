// src/lib/examItemIntegrity.ts

export const ALL_EXAM_SESSION_KEYS: readonly string[] = [
  "restoreExamQuestions",
  "examQuestions",
  "examTitle",
  "examSubTitle",
  "examType",
  "examMode",
  "testCategory",
  "testSourceFilter",
  "diagnosticQuestionIds",
  "quarterlyQuestionIds",
  "majorGrade",
  "avgDifficulty",
  "scopeStart",
  "scopeEnd",
  "editOriginalType",
  "editOriginalId",
  "editStudentId",
  "editClassId",
  "editMasterId",
  "examUserMergedTextQuestions",
  "examHiddenImageQuestions",
  "clinicTargetStudentId",
  "clinicTargetClassId",
  "clinicTargetStudentIds",
  "editHomeworkId",
  "editExamId",
  "examEditForceInPlace",
  "examEditMigratePending",
  "duplicateExamId",
  "splitHomeworkIds",
  "splitCommonTqIds",
  "isClinicMode",
  "isBetaSixTwinMode",
  "bulkPrintData",
];

export function clearExamBuilderSessionKeys(extraKeys: string[] = []): void {
  if (typeof window === "undefined") return;
  try {
    [...ALL_EXAM_SESSION_KEYS, ...extraKeys].forEach((k) => sessionStorage.removeItem(k));
  } catch {
    // ignore storage access errors
  }
}

export function normalizeExamQuestionId(rawId: any): string {
  if (rawId === null || rawId === undefined) return "";
  return String(rawId).trim().replace(/_added_\d+$/, "");
}

/**
 * exam_item 목록에서 동일 question_id 중복 행을 안전하게 제거하고,
 * 첫 등장 순서(sort_order 오름차순)를 보존합니다.
 */
export function dedupeExamItems<
  T extends { question_id: any; sort_order?: any; exam_item_id?: any }
>(items: T[] | null | undefined): {
  uniqueItems: T[];
  duplicateExamItemIds: any[];
  hadDuplicates: boolean;
} {
  if (!Array.isArray(items) || items.length === 0) {
    return { uniqueItems: [], duplicateExamItemIds: [], hadDuplicates: false };
  }

  const sorted = [...items].sort((a, b) => {
    const sa = Number(a?.sort_order ?? 0) || 0;
    const sb = Number(b?.sort_order ?? 0) || 0;
    if (sa !== sb) return sa - sb;
    const ia = Number(a?.exam_item_id ?? 0) || 0;
    const ib = Number(b?.exam_item_id ?? 0) || 0;
    return ia - ib;
  });

  const seenQIds = new Set<string>();
  const uniqueItems: T[] = [];
  const duplicateExamItemIds: any[] = [];
  let hadDuplicates = false;

  for (const item of sorted) {
    const qKey = normalizeExamQuestionId(item?.question_id);
    if (!qKey || qKey === "null" || qKey === "undefined") {
      hadDuplicates = true;
      if (item?.exam_item_id != null) duplicateExamItemIds.push(item.exam_item_id);
      continue;
    }
    if (seenQIds.has(qKey)) {
      hadDuplicates = true;
      if (item?.exam_item_id != null) duplicateExamItemIds.push(item.exam_item_id);
      continue;
    }
    seenQIds.add(qKey);
    uniqueItems.push({
      ...item,
      question_id: qKey,
      sort_order: uniqueItems.length + 1,
    });
  }

  return { uniqueItems, duplicateExamItemIds, hadDuplicates };
}

/**
 * question_db 와 textbook_question 양쪽에서 청크 단위로 안전하게 문항을 조회합니다.
 * - 100개 초과 문항 URL 길이 잘림 방지
 * - tq_id(숫자형) 및 textbook_question 전용 문항이 filter(Boolean)으로 증발하는 현상 방지
 */
export async function fetchQuestionsWithFallback(
  supabaseClient: any,
  rawQuestionIds: any[]
): Promise<Map<string, any>> {
  const qMap = new Map<string, any>();
  if (!Array.isArray(rawQuestionIds) || rawQuestionIds.length === 0) {
    return qMap;
  }

  const normalizedIds = Array.from(
    new Set(
      rawQuestionIds
        .map((id) => normalizeExamQuestionId(id))
        .filter((id) => id && id !== "null" && id !== "undefined")
    )
  );
  if (normalizedIds.length === 0) return qMap;

  const stringOrUuidIds = normalizedIds.filter((id) => !/^\d+$/.test(id));
  const numericTqIds = normalizedIds
    .filter((id) => /^\d+$/.test(id))
    .map((id) => Number(id))
    .filter((n) => Number.isFinite(n));

  const chunkSize = 120;

  // 1) question_db 조회 (UUID / 문자열 question_id)
  if (stringOrUuidIds.length > 0) {
    for (let i = 0; i < stringOrUuidIds.length; i += chunkSize) {
      const chunk = stringOrUuidIds.slice(i, i + chunkSize);
      const { data } = await supabaseClient
        .from("question_db")
        .select("*")
        .in("question_id", chunk);
      if (Array.isArray(data)) {
        data.forEach((q: any) => {
          if (q?.question_id != null) {
            qMap.set(normalizeExamQuestionId(q.question_id), q);
          }
        });
      }
    }

    // 2) question_db에 없는 문자열/UUID ID는 textbook_question(question_id)에서 폴백 조회
    const missingStrIds = stringOrUuidIds.filter((id) => !qMap.has(id));
    if (missingStrIds.length > 0) {
      for (let i = 0; i < missingStrIds.length; i += chunkSize) {
        const chunk = missingStrIds.slice(i, i + chunkSize);
        const { data } = await supabaseClient
          .from("textbook_question")
          .select("*, question_db(*)")
          .in("question_id", chunk);
        if (Array.isArray(data)) {
          data.forEach((tq: any) => {
            const linkedQ = Array.isArray(tq.question_db) ? tq.question_db[0] : tq.question_db;
            const merged = {
              ...(linkedQ || {}),
              ...tq,
              question_id: tq.question_id || linkedQ?.question_id || String(tq.tq_id),
              tq_id: tq.tq_id,
              question: tq.question || linkedQ?.question || "",
              answer: tq.answer ?? linkedQ?.answer ?? "",
              page_number:
                tq.page_number ??
                linkedQ?.page_number ??
                linkedQ?.final_printed_page ??
                linkedQ?.detected_page_num ??
                null,
              question_number: tq.question_number || linkedQ?.question_number || "",
              image_url: tq.image_url || linkedQ?.image_url || null,
              image_2_url: tq.image_2_url || linkedQ?.image_2_url || null,
              answer_image_url: tq.answer_image_url || linkedQ?.answer_image_url || null,
              answer_image_2_url: tq.answer_image_2_url || linkedQ?.answer_image_2_url || null,
            };
            if (merged.question_id) qMap.set(normalizeExamQuestionId(merged.question_id), merged);
            if (tq.tq_id != null) qMap.set(String(tq.tq_id), merged);
          });
        }
      }
    }
  }

  // 3) 숫자형 ID(tq_id)는 textbook_question 조회 후 question_db 정보 병합
  if (numericTqIds.length > 0) {
    for (let i = 0; i < numericTqIds.length; i += chunkSize) {
      const chunk = numericTqIds.slice(i, i + chunkSize);
      const { data } = await supabaseClient
        .from("textbook_question")
        .select("*, question_db(*)")
        .in("tq_id", chunk);
      if (Array.isArray(data)) {
        data.forEach((tq: any) => {
          const linkedQ = Array.isArray(tq.question_db) ? tq.question_db[0] : tq.question_db;
          const merged = {
            ...(linkedQ || {}),
            ...tq,
            question_id: String(tq.tq_id),
            real_question_id: tq.question_id || linkedQ?.question_id || null,
            tq_id: tq.tq_id,
            question: tq.question || linkedQ?.question || "",
            answer: tq.answer ?? linkedQ?.answer ?? "",
            page_number:
              tq.page_number ??
              linkedQ?.page_number ??
              linkedQ?.final_printed_page ??
              linkedQ?.detected_page_num ??
              null,
            question_number: tq.question_number || linkedQ?.question_number || "",
            image_url: tq.image_url || linkedQ?.image_url || null,
            image_2_url: tq.image_2_url || linkedQ?.image_2_url || null,
            answer_image_url: tq.answer_image_url || linkedQ?.answer_image_url || null,
            answer_image_2_url: tq.answer_image_2_url || linkedQ?.answer_image_2_url || null,
          };
          qMap.set(String(tq.tq_id), merged);
          if (merged.real_question_id && !qMap.has(normalizeExamQuestionId(merged.real_question_id))) {
            qMap.set(normalizeExamQuestionId(merged.real_question_id), {
              ...merged,
              question_id: normalizeExamQuestionId(merged.real_question_id),
            });
          }
        });
      }
    }
  }

  return qMap;
}

/**
 * qMap에서 문항을 찾고, 원문 DB에서 삭제된 경우에도 문항이 증발하여 번호가 밀리거나
 * 저장 시 exam_item에서 영구 삭제되지 않도록 안전한 플레이스홀더를 반환합니다.
 */
export function resolveQuestionOrPlaceholder(
  qMap: Map<string, any>,
  rawQuestionId: any,
  fallbackOrder?: number
): any {
  const key = normalizeExamQuestionId(rawQuestionId);
  const found = qMap.get(key);
  if (found) {
    return { ...found, question_id: key };
  }
  return {
    question_id: key,
    question: "(원문 DB에서 조회되지 않는 문항입니다)",
    answer: "-",
    question_number: fallbackOrder ? String(fallbackOrder) : "",
    difficulty: "중",
    is_missing_placeholder: true,
  };
}
