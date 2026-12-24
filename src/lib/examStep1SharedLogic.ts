// src/lib/examStep1SharedLogic.ts
// 시험지 출제 Step 1 진단평가·분기평가·6배수 베타 트리 판별 공용 순수 로직 (서버 캐시 API · 클라이언트 공용)

export const DIAGNOSTIC_SEMESTERS: {
  group: string;
  groupOrder: number;
  label: string;
  order: number;
  baseSource: string;
  gradeCode: string;
  isMiddle?: boolean;
}[] = [
  { group: "초등 저학년 (1~3학년)", groupOrder: 1, label: "1학년 1학기", order: 1, baseSource: "초등 입학테스트지 1-1", gradeCode: "1-1" },
  { group: "초등 저학년 (1~3학년)", groupOrder: 1, label: "1학년 2학기", order: 2, baseSource: "초등 입학테스트지 1-2", gradeCode: "1-2" },
  { group: "초등 저학년 (1~3학년)", groupOrder: 1, label: "2학년 1학기", order: 3, baseSource: "초등 입학테스트지 2-1", gradeCode: "2-1" },
  { group: "초등 저학년 (1~3학년)", groupOrder: 1, label: "2학년 2학기", order: 4, baseSource: "초등 입학테스트지 2-2", gradeCode: "2-2" },
  { group: "초등 저학년 (1~3학년)", groupOrder: 1, label: "3학년 1학기", order: 5, baseSource: "초등 입학테스트지 3-1", gradeCode: "3-1" },
  { group: "초등 저학년 (1~3학년)", groupOrder: 1, label: "3학년 2학기", order: 6, baseSource: "초등 입학테스트지 3-2", gradeCode: "3-2" },
  { group: "초등 고학년 (4~6학년)", groupOrder: 2, label: "4학년 1학기", order: 1, baseSource: "초등 입학테스트지 4-1", gradeCode: "4-1" },
  { group: "초등 고학년 (4~6학년)", groupOrder: 2, label: "4학년 2학기", order: 2, baseSource: "초등 입학테스트지 4-2", gradeCode: "4-2" },
  { group: "초등 고학년 (4~6학년)", groupOrder: 2, label: "5학년 1학기", order: 3, baseSource: "초등 입학테스트지 5-1", gradeCode: "5-1" },
  { group: "초등 고학년 (4~6학년)", groupOrder: 2, label: "5학년 2학기", order: 4, baseSource: "초등 입학테스트지 5-2", gradeCode: "5-2" },
  { group: "초등 고학년 (4~6학년)", groupOrder: 2, label: "6학년 1학기", order: 5, baseSource: "초등 입학테스트지 6-1", gradeCode: "6-1" },
  { group: "초등 고학년 (4~6학년)", groupOrder: 2, label: "6학년 2학기", order: 6, baseSource: "초등 입학테스트지 6-2", gradeCode: "6-2" },
  { group: "중등 진단평가", groupOrder: 3, label: "중 1학년 1학기", order: 1, baseSource: "중등 입학테스트지 7-1", gradeCode: "7-1", isMiddle: true },
  { group: "중등 진단평가", groupOrder: 3, label: "중 1학년 2학기", order: 2, baseSource: "중등 입학테스트지 7-2", gradeCode: "7-2", isMiddle: true },
];

export const getDiagnosticQuarterInfo = (createdAt?: string | null) => {
  if (!createdAt) {
    return { key: "DEFAULT", label: "기본 버전", sortOrder: 0 };
  }
  const d = new Date(createdAt);
  if (isNaN(d.getTime())) {
    return { key: "DEFAULT", label: "기본 버전", sortOrder: 0 };
  }
  // KST (UTC+9) 기준 연도 및 분기 산출
  const kst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  const year = kst.getUTCFullYear();
  const yy = String(year).slice(-2);
  const month = kst.getUTCMonth() + 1;
  const quarter = Math.ceil(month / 3);
  return {
    key: `${yy}Q${quarter}`,
    label: `${yy}년 ${quarter}분기`,
    sortOrder: year * 10 + quarter,
  };
};

export const matchDiagnosticSemester = (
  q: { pdf_source?: string | null; source_book_name?: string | null; book_name?: string | null },
  sem: { baseSource: string; gradeCode: string; isMiddle?: boolean }
): boolean => {
  const srcText = `${q.pdf_source || ""} ${q.source_book_name || ""} ${q.book_name || ""}`.trim();
  if (!srcText) return false;
  if (srcText.includes(sem.baseSource)) return true;

  const isDiagText = srcText.includes("입학테스트") || srcText.includes("진단평가");
  if (!isDiagText) return false;

  const codeRegex = new RegExp(`(?:^|[^0-9])${sem.gradeCode}(?:[^0-9]|$)`);
  if (sem.isMiddle) {
    if (codeRegex.test(srcText)) return true;
    const subSem = sem.gradeCode.split("-")[1];
    const midAltRegex = new RegExp(`중(?:등)?\\s*1-${subSem}(?:[^0-9]|$)`);
    return midAltRegex.test(srcText);
  } else {
    if (srcText.includes("중등") || srcText.includes("중1")) return false;
    return codeRegex.test(srcText);
  }
};

export const QUARTERLY_SEMESTERS: {
  label: string;
  grade: number;
  semester: number;
  gradeCode: string;
  order: number;
}[] = [
  { label: "1학년 1학기", grade: 1, semester: 1, gradeCode: "1-1", order: 1 },
  { label: "1학년 2학기", grade: 1, semester: 2, gradeCode: "1-2", order: 2 },
  { label: "2학년 1학기", grade: 2, semester: 1, gradeCode: "2-1", order: 3 },
  { label: "2학년 2학기", grade: 2, semester: 2, gradeCode: "2-2", order: 4 },
  { label: "3학년 1학기", grade: 3, semester: 1, gradeCode: "3-1", order: 5 },
  { label: "3학년 2학기", grade: 3, semester: 2, gradeCode: "3-2", order: 6 },
  { label: "4학년 1학기", grade: 4, semester: 1, gradeCode: "4-1", order: 7 },
  { label: "4학년 2학기", grade: 4, semester: 2, gradeCode: "4-2", order: 8 },
  { label: "5학년 1학기", grade: 5, semester: 1, gradeCode: "5-1", order: 9 },
  { label: "5학년 2학기", grade: 5, semester: 2, gradeCode: "5-2", order: 10 },
  { label: "6학년 1학기", grade: 6, semester: 1, gradeCode: "6-1", order: 11 },
  { label: "6학년 2학기", grade: 6, semester: 2, gradeCode: "6-2", order: 12 },
];

export const hasQuarterlyLevelKeyword = (text: string, level: "MAX" | "PRO"): boolean => {
  if (!text) return false;
  if (level === "MAX") return /(?:^|[^a-zA-Z])max(?:[^a-zA-Z]|$)|맥스/i.test(text);
  return /(?:^|[^a-zA-Z])pro(?:[^a-zA-Z]|$)|프로/i.test(text);
};

export const matchQuarterlySemester = (
  q: {
    pdf_source?: string | null;
    source_book_name?: string | null;
    book_name?: string | null;
    derivation_type?: string | null;
  },
  sem: { label: string; grade: number; semester: number; gradeCode: string },
  level?: "MAX" | "PRO" | null
): boolean => {
  const bookName = String(q.book_name || "").normalize("NFC").trim();
  const sourceBookName = String(q.source_book_name || "").normalize("NFC").trim();
  const pdfSource = String(q.pdf_source || "").normalize("NFC").trim();
  const bookText = `${bookName} ${sourceBookName} ${pdfSource}`.trim();
  if (!bookText) return false;

  const deriv = String(q.derivation_type || "").trim().toUpperCase();
  if (
    deriv === "DERIVED" ||
    deriv === "AI_GENERATED" ||
    deriv === "파생" ||
    deriv === "TWIN" ||
    deriv === "쌍둥이" ||
    deriv === "유사" ||
    deriv === "SIMILAR"
  ) {
    return false;
  }
  if (/(?:쌍둥이|유사)\s*$/i.test(bookName) || /(?:쌍둥이|유사)\s*$/i.test(sourceBookName)) {
    return false;
  }

  if (!/분기\s*평가/i.test(bookText)) return false;
  if (/중등|중학교|중\s*[1-3]/.test(bookText)) return false;

  const korSemRegex = new RegExp(`${sem.grade}\\s*학년\\s*${sem.semester}\\s*학기`);
  const codeRegex = new RegExp(`(?:^|[^0-9])${sem.grade}-${sem.semester}(?:[^0-9]|$)`);
  if (!korSemRegex.test(bookText) && !codeRegex.test(bookText)) return false;

  if (level) {
    const primaryBookText = `${bookName} ${sourceBookName}`.trim() || bookText;
    const hasMax = hasQuarterlyLevelKeyword(primaryBookText, "MAX");
    const hasPro = hasQuarterlyLevelKeyword(primaryBookText, "PRO");
    if (level === "MAX") {
      if (hasPro && !hasMax) return false;
      return true;
    }
    if (level === "PRO") {
      if (hasMax && !hasPro) return false;
      return true;
    }
  }
  return true;
};

export const filterQuarterlyQuestionsByLevel = <
  T extends {
    pdf_source?: string | null;
    source_book_name?: string | null;
    book_name?: string | null;
    derivation_type?: string | null;
  }
>(
  rows: T[],
  sem: { label: string; grade: number; semester: number; gradeCode: string },
  level: "MAX" | "PRO" | null
): T[] => {
  const candidates = (rows || []).filter((q) => matchQuarterlySemester(q, sem, level));
  if (!level || candidates.length === 0) return candidates;

  const explicitMatches = candidates.filter((q) => {
    const primaryBookText =
      `${q.book_name || ""} ${q.source_book_name || ""}`.normalize("NFC").trim() ||
      String(q.pdf_source || "").normalize("NFC").trim();
    return hasQuarterlyLevelKeyword(primaryBookText, level);
  });
  return explicitMatches.length > 0 ? explicitMatches : candidates;
};

export function buildDiagAndQuarterlyStep1Payload(
  diagRows: any[],
  quarterlyRows: any[]
): {
  diagTree: Record<string, any>;
  qIdsByItemId: Record<string, string[]>;
} {
  const diagTree: Record<string, any> = {};
  const qIdsMap: Record<string, string[]> = {};

  DIAGNOSTIC_SEMESTERS.forEach((sem) => {
    if (!diagTree[sem.group]) {
      diagTree[sem.group] = { sortOrder: sem.groupOrder, children: {} };
    }
    const matched = (diagRows || []).filter((q: any) => matchDiagnosticSemester(q, sem));
    const quarterMap = new Map<
      string,
      { key: string; label: string; sortOrder: number; qIds: string[] }
    >();

    matched.forEach((q: any) => {
      const qInfo = getDiagnosticQuarterInfo(q.created_at);
      if (!quarterMap.has(qInfo.key)) {
        quarterMap.set(qInfo.key, { ...qInfo, qIds: [] });
      }
      if (q.question_id) {
        quarterMap.get(qInfo.key)!.qIds.push(String(q.question_id));
      }
    });

    qIdsMap[sem.baseSource] = matched
      .map((q: any) => String(q.question_id))
      .filter(Boolean);

    const quarters = Array.from(quarterMap.values()).sort(
      (a, b) => a.sortOrder - b.sortOrder
    );

    if (quarters.length > 0) {
      const versionChildren: Record<string, any> = {};
      quarters.forEach((qtr) => {
        const versionItemId = `${sem.baseSource}__QTR__${qtr.key}`;
        qIdsMap[versionItemId] = qtr.qIds;
        versionChildren[qtr.label] = {
          itemId: versionItemId,
          sortOrder: qtr.sortOrder,
        };
      });
      diagTree[sem.group].children[sem.label] = {
        sortOrder: sem.order,
        defaultOpen: true,
        children: versionChildren,
      };
    } else {
      diagTree[sem.group].children[sem.label] = {
        itemId: sem.baseSource,
        sortOrder: sem.order,
      };
    }
  });

  QUARTERLY_SEMESTERS.forEach((sem) => {
    (["MAX", "PRO"] as const).forEach((lvl) => {
      const itemId = `분기평가__${sem.gradeCode}__${lvl}`;
      const matched = filterQuarterlyQuestionsByLevel(quarterlyRows || [], sem, lvl);
      qIdsMap[itemId] = matched
        .map((q: any) => String(q.question_id))
        .filter(Boolean);
    });
  });

  return { diagTree, qIdsByItemId: qIdsMap };
}
