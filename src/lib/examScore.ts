// src/lib/examScore.ts
// 대문항(그룹) 기준 균등 배점 + 서브문항((1),(2) 등) 분할 배점 및 TO/RO 부분점수(score_ratio) 계산 유틸리티

/**
 * 소수점 첫째 자리까지 반올림 (예: 97.5 -> 97.5, 100.0 -> 100)
 */
export function roundScore(val: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 10) / 10;
}

/**
 * 채점 기호(O, TO, RO, TC, X, TX 등)와 문항 배점(assignedScore), 마스터 채점 기준(metaMap)을 바탕으로
 * 획득 점수(newEarned), 정답 여부(isCorrectEq), 적용 비율(ratio)을 계산합니다.
 * - TC(선생님과 고침): 기본 ratio 0.00, isCorrectEq false (마무리 완료이나 점수는 0점)
 */
export function calcScoreRatio(
  code: string | null | undefined,
  assignedScore: number,
  metaMap?: Record<string, any>,
  isAdmission: boolean = false
): { newEarned: number; isCorrectEq: boolean; ratio: number } {
  if (!code) return { newEarned: 0, isCorrectEq: false, ratio: 0 };
  const c = String(code).trim();
  if (!c) return { newEarned: 0, isCorrectEq: false, ratio: 0 };

  const meta = metaMap?.[c];
  let ratio = 0;
  let isCorrectEq = false;

  if (meta) {
    const rawRatio =
      isAdmission && meta.admission_ratio !== undefined && meta.admission_ratio !== null
        ? meta.admission_ratio
        : meta.score_ratio;
    ratio = parseFloat(rawRatio);
    if (isNaN(ratio)) ratio = 0;
    if (ratio > 1) ratio = ratio / 100;

    if (isAdmission) {
      isCorrectEq = ratio > 0;
    } else if (c === "TC") {
      isCorrectEq =
        meta.is_correct === true ||
        String(meta.is_correct).toLowerCase() === "true";
    } else {
      isCorrectEq =
        meta.is_correct === true ||
        String(meta.is_correct).toLowerCase() === "true" ||
        ["O", "TO", "RO", "a", "b", "c"].includes(c);
    }
  } else {
    if (["O", "a", "b", "c"].includes(c)) {
      ratio = 1.0;
      isCorrectEq = true;
    } else if (c === "RO") {
      ratio = 1.0;
      isCorrectEq = true;
    } else if (c === "TO") {
      ratio = 0.8;
      isCorrectEq = true;
    } else if (c === "TC") {
      ratio = 0.0;
      isCorrectEq = false;
    } else if (c === "q") {
      ratio = isAdmission ? 0.0 : 0.5;
      isCorrectEq = false;
    } else {
      ratio = 0.0;
      isCorrectEq = false;
    }
  }

  const base = Number(assignedScore) || 0;
  const newEarned = Math.round((base * ratio + Number.EPSILON) * 1000) / 1000;
  return { newEarned, isCorrectEq, ratio };
}

/**
 * layout_settings에서 userMergedTextQuestions 배열을 안전하게 추출합니다.
 */
export function extractMergedQuestionGroups(layoutSettings: any): string[][] {
  if (!layoutSettings) return [];
  let s = layoutSettings;
  if (typeof s === "string") {
    try {
      s = JSON.parse(s);
    } catch {
      return [];
    }
  }
  if (Array.isArray(s?.userMergedTextQuestions)) {
    return s.userMergedTextQuestions
      .filter((arr: any) => Array.isArray(arr) && arr.length > 0)
      .map((arr: any[]) => arr.map((id: any) => String(id)));
  }
  return [];
}

/**
 * 시험 문항 목록(items)과 layout_settings(userMergedTextQuestions)를 기반으로
 * 대문항(그룹)당 배점을 먼저 구한 뒤(예: 20대문항이면 대문항당 5점),
 * 그룹 내 서브문항 개수로 나눈 세부 배점(예: 서브문항 2개면 각 2.5점) 맵을 반환합니다.
 */
export function buildExamQuestionScoreMap(
  items: { question_id: any; sort_order?: number; assigned_score?: any }[],
  layoutSettings?: any,
  examType?: string,
  totalQuestionsFallback?: number
): {
  scoreByQuestionId: Map<string, number>;
  groupCount: number;
  groups: { id: string; is_merged_text: boolean; items: any[]; groupScore: number; subScore: number }[];
} {
  const mergedArrays = extractMergedQuestionGroups(layoutSettings);
  const customGroupMap = new Map<string, string>();
  const customGroupSizeMap = new Map<string, number>();

  mergedArrays.forEach((arr, idx) => {
    const gId = `custom_group_${idx}`;
    customGroupSizeMap.set(gId, arr.length);
    arr.forEach((qid) => customGroupMap.set(String(qid), gId));
  });

  const scoreByQuestionId = new Map<string, number>();

  if (!items || items.length === 0) {
    const flatCount = totalQuestionsFallback || 1;
    const extraSubItems = mergedArrays.reduce(
      (acc, arr) => acc + Math.max(0, arr.length - 1),
      0
    );
    const groupCount = Math.max(1, flatCount - extraSubItems);
    const baseGroupScore = 100 / groupCount;

    mergedArrays.forEach((arr) => {
      const subScore = baseGroupScore / (arr.length || 1);
      arr.forEach((qid) => scoreByQuestionId.set(String(qid), subScore));
    });

    return { scoreByQuestionId, groupCount, groups: [] };
  }

  const sortedItems = [...items].sort(
    (a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0)
  );

  const groupMap = new Map<
    string,
    { id: string; is_merged_text: boolean; items: any[]; groupScore: number; subScore: number }
  >();
  const groups: {
    id: string;
    is_merged_text: boolean;
    items: any[];
    groupScore: number;
    subScore: number;
  }[] = [];

  sortedItems.forEach((item, idx) => {
    const qidStr = String(item.question_id);
    const customGId = customGroupMap.get(qidStr);
    const gId = customGId || `single_${qidStr}_${idx}`;

    if (!groupMap.has(gId)) {
      const newG = {
        id: gId,
        is_merged_text: !!customGId,
        items: [] as any[],
        groupScore: 0,
        subScore: 0,
      };
      groupMap.set(gId, newG);
      groups.push(newG);
    }
    groupMap.get(gId)!.items.push(item);
  });

  const groupCount = groups.length || 1;
  const baseGroupScore = 100 / groupCount;
  const isAdmissionExam = Boolean(
    examType &&
      (examType.includes("입학테스트") ||
        examType.includes("진단평가") ||
        examType.includes("분기평가") ||
        examType.includes("분기테스트"))
  );

  groups.forEach((g) => {
    const explicitMax = Math.max(
      ...g.items.map((i: any) => parseFloat(i.assigned_score) || 0)
    );
    const groupMaxScore =
      isAdmissionExam && explicitMax > 0 ? explicitMax : baseGroupScore;
    const subScore = groupMaxScore / (g.items.length || 1);

    g.groupScore = groupMaxScore;
    g.subScore = subScore;

    g.items.forEach((item: any) => {
      scoreByQuestionId.set(String(item.question_id), subScore);
    });
  });

  return { scoreByQuestionId, groupCount, groups };
}

/**
 * 클리닉/오답 정정 단계 기호 (최초 원점수 산정에서는 제외)
 */
export const RETRY_GRADING_CODES = new Set(["RO", "TO", "TC", "TX"]);

/**
 * 단일 세부문항의 최초 채점(원점수) 획득 점수 및 최종(정정 포함) 점수를 산출합니다.
 * - 분기평가·중간평가·주간테스트의 최초 점수(원점수)에서:
 *   - O, a, b, c 등(score_ratio = 1.0): 100% 인정
 *   - q 등 부분점수 기호(0 < score_ratio < 1.0): master_grading_code.score_ratio 비율(기본 50%) 부분점수 인정
 *   - p, X, x, y, z 등(score_ratio = 0.0): 0점 (단, master_grading_code에서 score_ratio 조정 시 동적 반영)
 *   - RO, TO, TC, TX(오답 정정 기호): 최초 원점수(initEarned)는 0점, 최종 점수(finEarned)에만 반영
 */
export function calcInitialExamItemEarned(
  ans: { grading_code?: string | null; is_correct?: boolean | string | null } | null | undefined,
  subScore: number,
  metaMap?: Record<string, any>
): {
  code: string;
  initEarned: number;
  finEarned: number;
  initRatio: number;
  isRetryCode: boolean;
  isFullInitial: boolean;
  isPartialInitial: boolean;
} {
  const base = Number(subScore) || 0;
  if (!ans) {
    return {
      code: "",
      initEarned: 0,
      finEarned: 0,
      initRatio: 0,
      isRetryCode: false,
      isFullInitial: false,
      isPartialInitial: false,
    };
  }

  const code = ans.grading_code ? String(ans.grading_code).trim() : "";
  if (code) {
    const finCalc = calcScoreRatio(code, base, metaMap, false);
    if (RETRY_GRADING_CODES.has(code)) {
      return {
        code,
        initEarned: 0,
        finEarned: finCalc.newEarned,
        initRatio: 0,
        isRetryCode: true,
        isFullInitial: false,
        isPartialInitial: false,
      };
    }

    return {
      code,
      initEarned: finCalc.newEarned,
      finEarned: finCalc.newEarned,
      initRatio: finCalc.ratio,
      isRetryCode: false,
      isFullInitial: finCalc.ratio >= 0.999,
      isPartialInitial: finCalc.ratio > 0 && finCalc.ratio < 0.999,
    };
  }

  const isBoolCorrect =
    ans.is_correct === true || String(ans.is_correct || "").toLowerCase() === "true";
  if (isBoolCorrect) {
    return {
      code: "",
      initEarned: base,
      finEarned: base,
      initRatio: 1,
      isRetryCode: false,
      isFullInitial: true,
      isPartialInitial: false,
    };
  }

  return {
    code: "",
    initEarned: 0,
    finEarned: 0,
    initRatio: 0,
    isRetryCode: false,
    isFullInitial: false,
    isPartialInitial: false,
  };
}

/**
 * 대문항의 획득 점수와 배점을 바탕으로 O / △(TRI) / X 결과 기호를 판별합니다.
 * - O: 배점 만점 획득 (단일문항 O/a/b/c 또는 모든 서브문항 완답)
 * - TRI(△): abc/xyz/pq 부분점수(예: q) 획득 또는 서브문항 중 일부만 정답
 * - X: 0점
 */
export function resolveMainQuestionTriStatus(
  initEarned: number,
  maxScore: number
): "O" | "TRI" | "X" {
  if (maxScore > 0 && initEarned >= maxScore - 0.05) return "O";
  if (initEarned > 0) return "TRI";
  return "X";
}

export interface PeriodicMainQuestionGroupConfig {
  id: string;
  qNum: number;
  sort_order: number;
  maxScore: number;
  subScore: number;
  items: {
    sort_order: number;
    assigned_score: any;
    question_id: string;
    question: any;
  }[];
}

/**
 * 정기평가(분기평가 30대문항 / 중간평가 20대문항)의 세부문항을 대문항 그룹으로 묶고
 * 대문항 배점(maxScore) 및 서브문항 분할 배점(subScore)을 산출합니다.
 */
export function buildPeriodicMainQuestionConfigs(
  rawItems: { question_id: any; sort_order?: any; assigned_score?: any }[],
  qMap: Record<string, any>,
  layoutSettings?: any,
  options?: {
    expectedMainCount?: number;
    isWeightedExam?: boolean;
  }
): {
  groupConfigs: PeriodicMainQuestionGroupConfig[];
  useExplicitGroupMax: boolean;
} {
  const sortedRaw = [...(rawItems || [])].sort(
    (a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0)
  );
  if (sortedRaw.length === 0) {
    return { groupConfigs: [], useExplicitGroupMax: false };
  }

  const expectedMainCount = options?.expectedMainCount || 30;
  const isWeightedExam = Boolean(options?.isWeightedExam);

  const mergedArrays = extractMergedQuestionGroups(layoutSettings);
  const customGroupMap = new Map<string, string>();
  mergedArrays.forEach((arr, idx) => {
    const gId = `custom_group_${idx}`;
    arr.forEach((qid) => customGroupMap.set(String(qid), gId));
  });

  const examQIdSet = new Set(sortedRaw.map((it) => String(it.question_id)));
  const parentCountMap = new Map<string, number>();
  sortedRaw.forEach((it) => {
    const q = qMap[String(it.question_id)] || {};
    const pId = String(q.parent_question_id || q.parent_tq_id || "").trim();
    if (pId && pId !== "null") {
      parentCountMap.set(pId, (parentCountMap.get(pId) || 0) + 1);
    }
  });

  const buildGroups = (allowSourcePageMerge: boolean) => {
    const gm = new Map<string, { id: string; sort_order: number; items: any[] }>();
    const list: { id: string; sort_order: number; items: any[] }[] = [];

    sortedRaw.forEach((item, idx) => {
      const qidStr = String(item.question_id);
      const q = qMap[qidStr] || {};
      let gId = customGroupMap.get(qidStr) || "";

      if (!gId) {
        const pId = String(q.parent_question_id || q.parent_tq_id || "").trim();
        if (
          pId &&
          pId !== "null" &&
          (examQIdSet.has(pId) || (parentCountMap.get(pId) || 0) > 1)
        ) {
          gId = `parent_${pId}`;
        } else if (examQIdSet.has(qidStr) && (parentCountMap.get(qidStr) || 0) >= 1) {
          gId = `parent_${qidStr}`;
        }
      }

      if (!gId && allowSourcePageMerge) {
        const src = String(q.pdf_source || "").trim();
        const page = String(q.detected_page_num || q.final_printed_page || "").trim();
        const baseNumMatch = String(q.question_number || "").match(/\d+/);
        if (src && page && baseNumMatch) {
          gId = `src_${src}_${page}_${baseNumMatch[0]}`;
        }
      }

      if (!gId) gId = `single_${qidStr}_${idx}`;

      if (!gm.has(gId)) {
        const newG = {
          id: gId,
          sort_order: Number(item.sort_order) || idx,
          items: [] as any[],
        };
        gm.set(gId, newG);
        list.push(newG);
      }
      gm.get(gId)!.items.push({
        sort_order: Number(item.sort_order) || idx,
        assigned_score: item.assigned_score,
        question_id: qidStr,
        question: q,
      });
    });

    list.forEach((g) => {
      g.sort_order = Math.min(...g.items.map((i) => i.sort_order));
    });
    list.sort((a, b) => a.sort_order - b.sort_order);
    return list;
  };

  let groups = buildGroups(false);
  if (mergedArrays.length === 0 && groups.length > expectedMainCount) {
    const fbGroups = buildGroups(true);
    if (fbGroups.length >= Math.min(10, expectedMainCount)) {
      groups = fbGroups;
    }
  }

  const groupCount = groups.length || 1;
  const baseGroupScore = 100 / groupCount;
  const explicitMaxes = groups.map((g) =>
    Math.max(...g.items.map((i: any) => parseFloat(i.assigned_score) || 0))
  );
  const useExplicitGroupMax =
    isWeightedExam && explicitMaxes.reduce((acc, v) => acc + v, 0) > 0;

  const groupConfigs: PeriodicMainQuestionGroupConfig[] = groups.map((g, idx) => {
    const gMax =
      useExplicitGroupMax && explicitMaxes[idx] > 0 ? explicitMaxes[idx] : baseGroupScore;
    const subScore = gMax / (g.items.length || 1);
    return {
      ...g,
      qNum: idx + 1,
      maxScore: gMax,
      subScore,
    };
  });

  return { groupConfigs, useExplicitGroupMax };
}

/**
 * 정기평가 대문항 그룹별로 학생 답안을 채점하여 총점 및 대문항별 O / △ / X 결과를 반환합니다.
 */
export function scorePeriodicMainQuestions(
  groupConfigs: PeriodicMainQuestionGroupConfig[],
  ansByQId: Map<string, any>,
  metaMap?: Record<string, any>
): {
  hasGraded: boolean;
  initTotal: number;
  fullCorrectCount: number;
  partialCount: number;
  wrongCount: number;
  perGroup: {
    qNum: number;
    initEarned: number;
    maxScore: number;
    status: "O" | "TRI" | "X";
    subGrades: {
      question_id: string;
      code: string;
      earned: number;
      subScore: number;
    }[];
  }[];
} {
  let initTotal = 0;
  let fullCorrectCount = 0;
  let partialCount = 0;
  let wrongCount = 0;
  let gradedItemCount = 0;

  const perGroup = groupConfigs.map((g) => {
    let gInit = 0;
    const subGrades = g.items.map((it) => {
      const ans = ansByQId.get(String(it.question_id));
      if (ans && (ans.grading_code || ans.is_correct != null)) {
        gradedItemCount += 1;
      }
      const res = calcInitialExamItemEarned(ans, g.subScore, metaMap);
      gInit += res.initEarned;
      return {
        question_id: String(it.question_id),
        code: res.code || (res.isFullInitial ? "O" : ""),
        earned: res.initEarned,
        subScore: g.subScore,
      };
    });

    gInit = Math.min(g.maxScore, gInit);
    initTotal += gInit;

    const status = resolveMainQuestionTriStatus(gInit, g.maxScore);
    if (status === "O") fullCorrectCount += 1;
    else if (status === "TRI") partialCount += 1;
    else wrongCount += 1;

    return {
      qNum: g.qNum,
      initEarned: gInit,
      maxScore: g.maxScore,
      status,
      subGrades,
    };
  });

  return {
    hasGraded: gradedItemCount > 0,
    initTotal,
    fullCorrectCount,
    partialCount,
    wrongCount,
    perGroup,
  };
}

