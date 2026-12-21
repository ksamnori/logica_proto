// src/lib/boardPreviewBookCatalog.ts
// /board-preview 상단 교재·배치 선택기를 위한 다차원 분류(판본상태 · 시리즈/과정 · 학년/단계 · 교재유형) 및 권·단원 묶음 엔진

export type CatalogStageKey = "DRAFT" | "REVIEW" | "PUBLISHED" | "EXTRA_DB";
export type CatalogRoleKey = "main" | "workbook" | "extra";
export type CatalogSubCourse = "PRO" | "MAX" | "CORE" | null;

export interface CatalogSourceItem {
  sourceKey: string;
  rawKind: "book" | "batch";
  rawTitle: string;
  displayTitle: string;
  searchNorm: string;
  stage: CatalogStageKey;
  stageBadge: string;
  seriesKey: string;
  seriesLabel: string;
  seriesOrder: number;
  subCourse: CatalogSubCourse;
  subCourseOrder: number;
  gradeFilterKey: string;
  gradeFilterLabel: string;
  gradeSectionKey: string;
  gradeSectionLabel: string;
  gradeOrder: number;
  termOrVol: number;
  unitNum: number;
  circledVolNum: number;
  roleKey: CatalogRoleKey;
  roleLabel: string;
  roleOrder: number;
  isOldEdition: boolean;
  isTwinOrSimilar: boolean;
  volumeGroupKey: string;
  volumeGroupTitle: string;
  shortChipLabel: string;
  problemsTotal?: number;
  nonProblemsTotal?: number;
  createdOrder: number;
}

export interface CatalogVolumeBucket {
  volumeKey: string;
  volumeTitle: string;
  seriesKey: string;
  seriesLabel: string;
  seriesOrder: number;
  subCourse: CatalogSubCourse;
  subCourseOrder: number;
  gradeSectionKey: string;
  gradeSectionLabel: string;
  gradeOrder: number;
  termOrVol: number;
  mainItems: CatalogSourceItem[];
  workbookItems: CatalogSourceItem[];
  extraItems: CatalogSourceItem[];
  totalCount: number;
}

export interface CatalogGradeSection {
  sectionKey: string;
  sectionLabel: string;
  sectionOrder: number;
  volumes: CatalogVolumeBucket[];
  itemCount: number;
}

const OLD_EDITION_RE = /\(\s*구판\s*\)|\[\s*구판\s*\]|(?:^|[\s_.-])구판(?:[\s_.-]|\.pdf|$)/i;

const CIRCLED_NUM_MAP: Record<string, number> = {
  "①": 1,
  "②": 2,
  "③": 3,
  "④": 4,
  "⑤": 5,
  "⑥": 6,
  "⑦": 7,
  "⑧": 8,
  "⑨": 9,
  "⑩": 10,
};

const REVERSE_CIRCLED = ["", "①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩"];

function detectGradeInfo(title: string, canonicalKey: string): {
  gradeFilterKey: string;
  gradeFilterLabel: string;
  gradeSectionKey: string;
  gradeSectionLabel: string;
  gradeOrder: number;
  termOrVol: number;
  circledVolNum: number;
} {
  let termOrVol = 0;
  let circledVolNum = 0;

  for (const [ch, num] of Object.entries(CIRCLED_NUM_MAP)) {
    if (title.includes(ch)) {
      circledVolNum = num;
      termOrVol = num;
      break;
    }
  }
  if (termOrVol === 0) {
    const volM = title.match(/(\d{1,2})\s*권/);
    if (volM) {
      circledVolNum = Number(volM[1]) || 0;
      termOrVol = circledVolNum;
    }
  }

  // 1) canonical_key 우선 파싱 (예: E|PRO|4-3|워크북|3, M|CORE|7-1|본책|1)
  const ckParts = canonicalKey.split("|");
  if (ckParts.length === 5) {
    const [school, , gv] = ckParts;
    const gvM = gv.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
    if (gvM) {
      const gNum = Number(gvM[1]);
      termOrVol = Number(gvM[2]) || termOrVol;
      if (school === "M" || (gNum >= 7 && gNum <= 9)) {
        const midG = gNum >= 7 ? gNum - 6 : gNum;
        if (midG >= 1 && midG <= 3) {
          return {
            gradeFilterKey: "MID",
            gradeFilterLabel: "중등",
            gradeSectionKey: `M${midG}`,
            gradeSectionLabel: `중등 ${midG}학년 (중${midG})`,
            gradeOrder: 200 + midG,
            termOrVol,
            circledVolNum,
          };
        }
      }
      if (school === "H" || gNum >= 10) {
        const highG = gNum >= 10 ? gNum - 9 : gNum;
        return {
          gradeFilterKey: "HIGH",
          gradeFilterLabel: "고등",
          gradeSectionKey: `H${highG}`,
          gradeSectionLabel: `고등 ${highG}학년`,
          gradeOrder: 300 + highG,
          termOrVol,
          circledVolNum,
        };
      }
      if (gNum >= 1 && gNum <= 6) {
        return {
          gradeFilterKey: `E${gNum}`,
          gradeFilterLabel: `초${gNum}`,
          gradeSectionKey: `E${gNum}`,
          gradeSectionLabel: `초등 ${gNum}학년 (초${gNum})`,
          gradeOrder: 100 + gNum,
          termOrVol,
          circledVolNum,
        };
      }
    }
  }

  // 2) 단계형 (예: A1단계, B2단계, C1단계)
  const stepM = title.match(/(?:^|[\s(])([KPSABCDEF])([1-9])?\s*단계/i);
  if (stepM) {
    const letter = stepM[1].toUpperCase();
    const sub = stepM[2] ? Number(stepM[2]) : 0;
    const baseMap: Record<string, number> = {
      K: 400,
      P: 404,
      S: 408,
      A: 410,
      B: 420,
      C: 430,
      D: 440,
      E: 450,
      F: 460,
    };
    const stepCode = sub > 0 ? `${letter}${sub}` : letter;
    return {
      gradeFilterKey: "STEP",
      gradeFilterLabel: "단계형",
      gradeSectionKey: `STEP_${letter}`,
      gradeSectionLabel: `${letter}단계 과정`,
      gradeOrder: (baseMap[letter] ?? 480) + sub,
      termOrVol,
      circledVolNum,
    };
  }

  // 3) 중등 / 고등 명시
  const isMid = /중등|중학|중\s*[123]/.test(title);
  const isHigh = /고등|고교|고\s*[123]/.test(title);

  const explicitMidM = title.match(/중(?:등|학)?\s*([123])(?:\s*-\s*([1-6]))?/);
  if (explicitMidM) {
    const mg = Number(explicitMidM[1]);
    if (explicitMidM[2]) termOrVol = Number(explicitMidM[2]) || termOrVol;
    return {
      gradeFilterKey: "MID",
      gradeFilterLabel: "중등",
      gradeSectionKey: `M${mg}`,
      gradeSectionLabel: `중등 ${mg}학년 (중${mg})`,
      gradeOrder: 200 + mg,
      termOrVol,
      circledVolNum,
    };
  }

  const gvMatch = title.match(/(?:^|[^\d])([1-9])\s*-\s*([1-6])(?![\d])/);
  if (gvMatch) {
    const gNum = Number(gvMatch[1]);
    termOrVol = Number(gvMatch[2]) || termOrVol;
    if (gNum >= 7 && gNum <= 9) {
      const mg = gNum - 6;
      return {
        gradeFilterKey: "MID",
        gradeFilterLabel: "중등",
        gradeSectionKey: `M${mg}`,
        gradeSectionLabel: `중등 ${mg}학년 (중${mg})`,
        gradeOrder: 200 + mg,
        termOrVol,
        circledVolNum,
      };
    }
    if (isMid && gNum >= 1 && gNum <= 3) {
      return {
        gradeFilterKey: "MID",
        gradeFilterLabel: "중등",
        gradeSectionKey: `M${gNum}`,
        gradeSectionLabel: `중등 ${gNum}학년 (중${gNum})`,
        gradeOrder: 200 + gNum,
        termOrVol,
        circledVolNum,
      };
    }
    if (isHigh && gNum >= 1 && gNum <= 3) {
      return {
        gradeFilterKey: "HIGH",
        gradeFilterLabel: "고등",
        gradeSectionKey: `H${gNum}`,
        gradeSectionLabel: `고등 ${gNum}학년`,
        gradeOrder: 300 + gNum,
        termOrVol,
        circledVolNum,
      };
    }
    if (gNum >= 1 && gNum <= 6) {
      return {
        gradeFilterKey: `E${gNum}`,
        gradeFilterLabel: `초${gNum}`,
        gradeSectionKey: `E${gNum}`,
        gradeSectionLabel: `초등 ${gNum}학년 (초${gNum})`,
        gradeOrder: 100 + gNum,
        termOrVol,
        circledVolNum,
      };
    }
  }

  const elemHintM = title.match(/(?:초(?:등)?\s*([1-6])|([1-6])\s*학년)/);
  if (elemHintM) {
    const eg = Number(elemHintM[1] || elemHintM[2]);
    if (eg >= 1 && eg <= 6) {
      return {
        gradeFilterKey: `E${eg}`,
        gradeFilterLabel: `초${eg}`,
        gradeSectionKey: `E${eg}`,
        gradeSectionLabel: `초등 ${eg}학년 (초${eg})`,
        gradeOrder: 100 + eg,
        termOrVol,
        circledVolNum,
      };
    }
  }

  return {
    gradeFilterKey: "ETC",
    gradeFilterLabel: "기타",
    gradeSectionKey: "ETC",
    gradeSectionLabel: "기타 · 공통 묶음",
    gradeOrder: 900,
    termOrVol,
    circledVolNum,
  };
}

function detectSeriesAndCourse(
  title: string,
  canonicalKey: string,
  gradeFilterKey: string
): {
  seriesKey: string;
  seriesLabel: string;
  seriesOrder: number;
  subCourse: CatalogSubCourse;
  subCourseOrder: number;
} {
  const upperCheck = `${title} ${canonicalKey}`.toUpperCase();
  let subCourse: CatalogSubCourse = null;
  let subCourseOrder = 0;
  if (upperCheck.includes("PRO") || /프로/.test(title)) {
    subCourse = "PRO";
    subCourseOrder = 1;
  } else if (upperCheck.includes("MAX") || /맥스/.test(title)) {
    subCourse = "MAX";
    subCourseOrder = 2;
  } else if (upperCheck.includes("CORE") || /코어/.test(title)) {
    subCourse = "CORE";
    subCourseOrder = 3;
  }

  const isLogica = /로지카|logica/i.test(title) || /^[EMH]\|(?:PRO|MAX|CORE)\|/i.test(canonicalKey);
  if (isLogica) {
    if (gradeFilterKey === "MID" || /중등/.test(title) || canonicalKey.startsWith("M|")) {
      return {
        seriesKey: "mid_logica",
        seriesLabel: "중등로지카",
        seriesOrder: 30,
        subCourse,
        subCourseOrder,
      };
    }
    if (subCourse === "PRO") {
      return {
        seriesKey: "elem_pro",
        seriesLabel: "초등로지카 PRO",
        seriesOrder: 10,
        subCourse,
        subCourseOrder,
      };
    }
    if (subCourse === "MAX") {
      return {
        seriesKey: "elem_max",
        seriesLabel: "초등로지카 MAX",
        seriesOrder: 20,
        subCourse,
        subCourseOrder,
      };
    }
    return {
      seriesKey: "elem_logica",
      seriesLabel: "초등로지카",
      seriesOrder: 25,
      subCourse,
      subCourseOrder,
    };
  }

  if (/문제해결사|풀업|pull[\s-]*up/i.test(title)) {
    return {
      seriesKey: "pullup",
      seriesLabel: "문제해결사 pull up",
      seriesOrder: 40,
      subCourse,
      subCourseOrder,
    };
  }

  if (/매직|magic/i.test(title)) {
    return { seriesKey: "magic", seriesLabel: "매직", seriesOrder: 50, subCourse, subCourseOrder };
  }
  if (/원리셈/.test(title)) {
    return { seriesKey: "wonrisem", seriesLabel: "원리셈", seriesOrder: 60, subCourse, subCourseOrder };
  }
  if (/교과셈/.test(title)) {
    return { seriesKey: "gyogwasem", seriesLabel: "초등 교과셈", seriesOrder: 70, subCourse, subCourseOrder };
  }
  if (/(?:top|탑)\s*사고력/i.test(title)) {
    return { seriesKey: "top_thinking", seriesLabel: "TOP 사고력 수학", seriesOrder: 80, subCourse, subCourseOrder };
  }

  if (/(?:평가|테스트)|문제은행/.test(title)) {
    return {
      seriesKey: "eval_bank",
      seriesLabel: "평가 · 문제은행",
      seriesOrder: 950,
      subCourse,
      subCourseOrder,
    };
  }

  const prefixMatch = title.match(
    /^([가-힣A-Za-z][가-힣A-Za-z\s]{1,18}?)(?=\s+(?:[A-Z]\d?\s*단계|\d\s*[-~]\s*\d|(?:초|중|고)\s*\d|\d\s*학년|[①②③④⑤⑥⑦⑧⑨⑩]|\d+\s*권|워크북|본책))/i
  );
  if (prefixMatch && prefixMatch[1].trim().length >= 2) {
    const lbl = prefixMatch[1].trim();
    return {
      seriesKey: `series:${lbl.replace(/\s+/g, "").toLowerCase()}`,
      seriesLabel: lbl,
      seriesOrder: 200,
      subCourse,
      subCourseOrder,
    };
  }

  return {
    seriesKey: "other",
    seriesLabel: "기타 교재",
    seriesOrder: 990,
    subCourse,
    subCourseOrder,
  };
}

function extractVolumeAndChip(params: {
  rawTitle: string;
  canonicalKey: string;
  roleKey: CatalogRoleKey;
  unitNum: number;
  circledVolNum: number;
  isOldEdition: boolean;
  isTwinOrSimilar: boolean;
}): { volumeTitle: string; shortChipLabel: string } {
  const { rawTitle, roleKey, unitNum, circledVolNum, isOldEdition, isTwinOrSimilar } = params;

  // 단원·초안·워크북·추가문제·권호 꼬리표를 떼어내어 공통 '권(Volume)' 제목을 구성
  let base = rawTitle
    .replace(/\(\s*구판\s*\)|\[\s*구판\s*\]/gi, " ")
    .replace(
      /\(\s*(?:[0-9a-zA-Z_.-]+\s+)?(?:원고\s*배치(?:\s*미리보기)?|검수\s*대기(?:\s*배치)?|개정판?\s*초안|단원\s*초안|초안)(?:\s+[0-9a-zA-Z_.-]+)?\s*\)/gi,
      " "
    )
    .replace(/\s+(?:개정\s*초안|개정판\s*초안|단원\s*초안|원고\s*배치|검수\s*대기\s*배치)\s*$/gi, " ")
    .replace(/(?:^|[\s._-])\d{1,2}\s*단원(?=$|[\s._()-])/g, " ")
    .replace(/\s*추가\s*문제(?:\s*쌍둥이|\s*유사)?\s*$/gi, " ")
    .replace(/\s*워크북\s*/gi, " ")
    .replace(/\s*[①②③④⑤⑥⑦⑧⑨⑩]\s*권?\s*$/g, " ")
    .replace(/\s+\d{1,2}\s*권\s*$/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[-_.,·]+$/, "")
    .trim();

  if (!base) base = rawTitle;

  let shortChipLabel = "통합본";
  if (unitNum > 0) {
    shortChipLabel = `${unitNum}단원`;
  } else if (circledVolNum > 0) {
    const c = REVERSE_CIRCLED[circledVolNum] || `${circledVolNum}`;
    shortChipLabel = `${c}권`;
  } else if (roleKey === "extra") {
    if (isTwinOrSimilar) shortChipLabel = "추가 쌍둥이";
    else if (/추가\s*문제/.test(rawTitle)) shortChipLabel = "추가문제";
    else shortChipLabel = rawTitle;
  } else {
    shortChipLabel = isOldEdition ? "통합본(구판)" : "출간 통합본";
  }

  return {
    volumeTitle: base,
    shortChipLabel,
  };
}

export function buildBoardPreviewCatalog(
  books: Array<Record<string, any>>,
  batches: Array<Record<string, any>>
): CatalogSourceItem[] {
  const items: CatalogSourceItem[] = [];
  let seq = 0;

  for (const b of books || []) {
    const rawTitle = String(b?.title || b?.book_name || "").normalize("NFC").trim();
    if (!rawTitle) continue;
    const canonicalKey = String(b?.canonical_key || "").normalize("NFC").trim();
    const bookType = String(b?.book_type || "").normalize("NFC").trim();
    const editionStatus = String(b?.edition_status || "").toUpperCase();
    const sourceKey = b?.book_id ? `book:${b.book_id}` : `name:${rawTitle}`;

    const isTwinOrSimilar = /쌍둥이|유사|TWIN|SIMILAR/i.test(rawTitle);
    const isExtraOrEval =
      editionStatus === "QDB_DIRECT" ||
      /추가\s*문제|쌍둥이|유사|(?:평가|테스트)|문제은행/i.test(rawTitle);

    let roleKey: CatalogRoleKey = "main";
    let roleLabel = "본교재";
    let roleOrder = 1;
    if (isExtraOrEval) {
      roleKey = "extra";
      roleLabel = /평가|테스트|문제은행/.test(rawTitle) ? "평가·파생" : "추가문제";
      roleOrder = 3;
    } else if (/워크북|\|워크북\|/i.test(`${rawTitle} ${canonicalKey}`) || bookType === "워크북") {
      roleKey = "workbook";
      roleLabel = "워크북";
      roleOrder = 2;
    }

    // DB에 제목은 '초등로지카 PRO 3-2'인데 book_type만 '워크북'인 경우 식별 표시
    const displayTitle =
      roleKey === "workbook" && !/워크북/.test(rawTitle) ? `${rawTitle} (워크북)` : rawTitle;

    let stage: CatalogStageKey = "PUBLISHED";
    let stageBadge = "출간";
    if (editionStatus === "DRAFT") {
      stage = "DRAFT";
      stageBadge = "초안";
    } else if (isExtraOrEval) {
      stage = "EXTRA_DB";
      stageBadge = /평가|테스트/.test(rawTitle) ? "테스트" : "추가DB";
    }

    let unitNum = 0;
    const ckParts = canonicalKey.split("|");
    if (ckParts.length === 5 && /^\d+$/.test(ckParts[4])) {
      unitNum = Number(ckParts[4]);
    } else {
      const unitM = rawTitle.match(/(\d{1,2})\s*단원/);
      if (unitM) unitNum = Number(unitM[1]) || 0;
    }

    const gv = detectGradeInfo(rawTitle, canonicalKey);
    const sc = detectSeriesAndCourse(rawTitle, canonicalKey, gv.gradeFilterKey);
    const isOldEdition = OLD_EDITION_RE.test(rawTitle);
    const { volumeTitle, shortChipLabel } = extractVolumeAndChip({
      rawTitle: displayTitle,
      canonicalKey,
      roleKey,
      unitNum,
      circledVolNum: gv.circledVolNum,
      isOldEdition,
      isTwinOrSimilar,
    });

    const volumeGroupKey = `${sc.seriesKey}::${gv.gradeSectionKey}::${volumeTitle
      .replace(/\s+/g, "")
      .toLowerCase()}`;

    const searchNorm = `${stageBadge} ${displayTitle} ${sc.seriesLabel} ${gv.gradeFilterLabel} ${roleLabel} ${canonicalKey}`
      .toLowerCase()
      .replace(/\s+/g, " ");

    items.push({
      sourceKey,
      rawKind: "book",
      rawTitle,
      displayTitle,
      searchNorm,
      stage,
      stageBadge,
      seriesKey: sc.seriesKey,
      seriesLabel: sc.seriesLabel,
      seriesOrder: sc.seriesOrder,
      subCourse: sc.subCourse,
      subCourseOrder: sc.subCourseOrder,
      gradeFilterKey: gv.gradeFilterKey,
      gradeFilterLabel: gv.gradeFilterLabel,
      gradeSectionKey: gv.gradeSectionKey,
      gradeSectionLabel: gv.gradeSectionLabel,
      gradeOrder: gv.gradeOrder,
      termOrVol: gv.termOrVol,
      unitNum,
      circledVolNum: gv.circledVolNum,
      roleKey,
      roleLabel,
      roleOrder,
      isOldEdition,
      isTwinOrSimilar,
      volumeGroupKey,
      volumeGroupTitle: volumeTitle,
      shortChipLabel,
      createdOrder: seq++,
    });
  }

  for (const bt of batches || []) {
    const batchId = String(bt?.batch_id || "").trim();
    if (!batchId) continue;
    const rawTitle = String(bt?.label || bt?.source_file_name || batchId).normalize("NFC").trim();
    const canonicalKey = String(bt?.canonical_key || "").normalize("NFC").trim();
    const batchStatus = String(bt?.status || "").toUpperCase();

    const isApplied = batchStatus === "APPLIED";
    const stage: CatalogStageKey = isApplied ? "DRAFT" : "REVIEW";
    const stageBadge = isApplied ? "초안" : "검수대기";

    let roleKey: CatalogRoleKey = "main";
    let roleLabel = "본교재";
    let roleOrder = 1;
    if (/워크북|\|워크북\|/i.test(`${rawTitle} ${canonicalKey}`)) {
      roleKey = "workbook";
      roleLabel = "워크북";
      roleOrder = 2;
    }

    let unitNum = 0;
    const ckParts = canonicalKey.split("|");
    if (ckParts.length === 5 && /^\d+$/.test(ckParts[4])) {
      unitNum = Number(ckParts[4]);
    } else {
      const unitM = rawTitle.match(/(\d{1,2})\s*단원/);
      if (unitM) unitNum = Number(unitM[1]) || 0;
    }

    const gv = detectGradeInfo(rawTitle, canonicalKey);
    const sc = detectSeriesAndCourse(rawTitle, canonicalKey, gv.gradeFilterKey);
    const { volumeTitle, shortChipLabel } = extractVolumeAndChip({
      rawTitle,
      canonicalKey,
      roleKey,
      unitNum,
      circledVolNum: gv.circledVolNum,
      isOldEdition: false,
      isTwinOrSimilar: false,
    });

    const volumeGroupKey = `${sc.seriesKey}::${gv.gradeSectionKey}::${volumeTitle
      .replace(/\s+/g, "")
      .toLowerCase()}`;

    const problemsTotal = Number(bt?.problems_total) || 0;
    const nonProblemsTotal = Number(bt?.non_problems_total) || 0;
    const displayTitle = `${rawTitle} · 문항 ${problemsTotal} / 비문항 ${nonProblemsTotal}`;
    const searchNorm = `${stageBadge} ${rawTitle} ${sc.seriesLabel} ${gv.gradeFilterLabel} ${roleLabel} ${canonicalKey}`
      .toLowerCase()
      .replace(/\s+/g, " ");

    items.push({
      sourceKey: `batch:${batchId}`,
      rawKind: "batch",
      rawTitle,
      displayTitle,
      searchNorm,
      stage,
      stageBadge,
      seriesKey: sc.seriesKey,
      seriesLabel: sc.seriesLabel,
      seriesOrder: sc.seriesOrder,
      subCourse: sc.subCourse,
      subCourseOrder: sc.subCourseOrder,
      gradeFilterKey: gv.gradeFilterKey,
      gradeFilterLabel: gv.gradeFilterLabel,
      gradeSectionKey: gv.gradeSectionKey,
      gradeSectionLabel: gv.gradeSectionLabel,
      gradeOrder: gv.gradeOrder,
      termOrVol: gv.termOrVol,
      unitNum,
      circledVolNum: gv.circledVolNum,
      roleKey,
      roleLabel,
      roleOrder,
      isOldEdition: false,
      isTwinOrSimilar: false,
      volumeGroupKey,
      volumeGroupTitle: volumeTitle,
      shortChipLabel,
      problemsTotal,
      nonProblemsTotal,
      createdOrder: seq++,
    });
  }

  return items;
}

const STAGE_ORDER: Record<CatalogStageKey, number> = {
  DRAFT: 1,
  REVIEW: 2,
  PUBLISHED: 3,
  EXTRA_DB: 4,
};

export function compareCatalogItemsCurriculum(a: CatalogSourceItem, b: CatalogSourceItem): number {
  if (a.seriesOrder !== b.seriesOrder) return a.seriesOrder - b.seriesOrder;
  if (a.seriesLabel !== b.seriesLabel) return a.seriesLabel.localeCompare(b.seriesLabel, "ko");
  if (a.gradeOrder !== b.gradeOrder) return a.gradeOrder - b.gradeOrder;
  if (a.termOrVol !== b.termOrVol) return a.termOrVol - b.termOrVol;
  if (a.subCourseOrder !== b.subCourseOrder) return a.subCourseOrder - b.subCourseOrder;
  if (a.roleOrder !== b.roleOrder) return a.roleOrder - b.roleOrder;
  // 단원 분할본(1단원~5단원)을 먼저 오름차순 배치하고 통합 출간본(unitNum === 0)을 뒤에 배치
  const ua = a.unitNum > 0 ? a.unitNum : 99;
  const ub = b.unitNum > 0 ? b.unitNum : 99;
  if (ua !== ub) return ua - ub;
  if (a.circledVolNum !== b.circledVolNum) return a.circledVolNum - b.circledVolNum;
  if (STAGE_ORDER[a.stage] !== STAGE_ORDER[b.stage]) return STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage];
  if (a.isOldEdition !== b.isOldEdition) return a.isOldEdition ? 1 : -1;
  return a.displayTitle.localeCompare(b.displayTitle, "ko", { numeric: true });
}

export function matchesCatalogQuery(item: CatalogSourceItem, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const tokens = q.split(/\s+/).filter(Boolean);
  const compactHay = item.searchNorm.replace(/\s+/g, "");
  return tokens.every((tok) => item.searchNorm.includes(tok) || compactHay.includes(tok));
}

export function groupCatalogItemsByGradeAndVolume(items: CatalogSourceItem[]): CatalogGradeSection[] {
  const sorted = [...items].sort(compareCatalogItemsCurriculum);
  const sectionMap = new Map<string, CatalogGradeSection>();
  const volMapBySection = new Map<string, Map<string, CatalogVolumeBucket>>();

  for (const it of sorted) {
    let sec = sectionMap.get(it.gradeSectionKey);
    if (!sec) {
      sec = {
        sectionKey: it.gradeSectionKey,
        sectionLabel: it.gradeSectionLabel,
        sectionOrder: it.gradeOrder,
        volumes: [],
        itemCount: 0,
      };
      sectionMap.set(it.gradeSectionKey, sec);
      volMapBySection.set(it.gradeSectionKey, new Map());
    }
    sec.itemCount += 1;

    const vMap = volMapBySection.get(it.gradeSectionKey)!;
    let vol = vMap.get(it.volumeGroupKey);
    if (!vol) {
      vol = {
        volumeKey: it.volumeGroupKey,
        volumeTitle: it.volumeGroupTitle,
        seriesKey: it.seriesKey,
        seriesLabel: it.seriesLabel,
        seriesOrder: it.seriesOrder,
        subCourse: it.subCourse,
        subCourseOrder: it.subCourseOrder,
        gradeSectionKey: it.gradeSectionKey,
        gradeSectionLabel: it.gradeSectionLabel,
        gradeOrder: it.gradeOrder,
        termOrVol: it.termOrVol,
        mainItems: [],
        workbookItems: [],
        extraItems: [],
        totalCount: 0,
      };
      vMap.set(it.volumeGroupKey, vol);
      sec.volumes.push(vol);
    }

    vol.totalCount += 1;
    if (it.roleKey === "workbook") vol.workbookItems.push(it);
    else if (it.roleKey === "extra") vol.extraItems.push(it);
    else vol.mainItems.push(it);
  }

  const sections = Array.from(sectionMap.values()).sort((a, b) => a.sectionOrder - b.sectionOrder);
  for (const sec of sections) {
    sec.volumes.sort((a, b) => {
      if (a.seriesOrder !== b.seriesOrder) return a.seriesOrder - b.seriesOrder;
      if (a.gradeOrder !== b.gradeOrder) return a.gradeOrder - b.gradeOrder;
      if (a.termOrVol !== b.termOrVol) return a.termOrVol - b.termOrVol;
      if (a.subCourseOrder !== b.subCourseOrder) return a.subCourseOrder - b.subCourseOrder;
      return a.volumeTitle.localeCompare(b.volumeTitle, "ko", { numeric: true });
    });
  }

  return sections;
}
