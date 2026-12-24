import {
  type SplitMode,
  type PreviewProblem,
  type PreviewNonProblem,
  type NpVisibilityMap,
  type LogicalUnit,
  type LandscapeSlide,
  DEFAULT_NP_VISIBILITY,
  classifyNonProblemCategory,
  isAutoConceptCheckBadgeTarget,
} from "./typesAndThemes";
import { CIRCLED_NUMS } from "./boardMathHtml";

/**
 * 본문 맨 앞줄에 구버전 병합으로 '2) 날짜의 합\n...' 같은 상위 소주제 캡슐 헤더가 붙어 있는 경우 분리합니다.
 * (실제 질문 문장이 아닌 1~2자리 번호 + ')' + 짧은 소주제 제목 줄만 상위 헤더로 분리)
 */
export function extractLeadingSubTopicHeader(rawText: string): { subTopic: string | null; restText: string } {
  const src = String(rawText || "");
  const m = src.match(/^\s*(\d{1,2}\)\s+[^\r\n]{1,42})\r?\n+([\s\S]+)$/);
  if (!m) return { subTopic: null, restText: src };
  const header = m[1].trim();
  if (/(?:세요|시오|합니까|입니까|인가요|봅시다|\?)\s*$/.test(header)) {
    return { subTopic: null, restText: src };
  }
  return { subTopic: header, restText: m[2].trim() };
}

/**
 * 구버전 병합 문항(예: p.79 #1)처럼 파란색 대표 탐구 안내문('~알아봅시다. □ 안에 알맞은 수를 써넣으세요.')과
 * 검은색 본문 발문('율이네 집에서... 물음에 답하세요.')이 한 텍스트 안에 줄바꿈으로 합쳐진 경우 첫 문단을 파란 대표 발문으로 분리합니다.
 */
export function splitInquiryLeadFromCommonStem(
  stem: string,
  hasExplicitLead: boolean
): { extractedLead: string | null; restStem: string } {
  const trimmed = String(stem || "").trim();
  if (hasExplicitLead || !trimmed.includes("\n")) {
    return { extractedLead: null, restStem: trimmed };
  }
  const m = trimmed.match(/^([^\r\n]+)\r?\n+([\s\S]+)$/);
  if (!m) return { extractedLead: null, restStem: trimmed };
  const firstPara = m[1].trim();
  const restParas = m[2].trim();
  const looksLikeInquiryLead =
    /(?:알아봅시다|읽어\s*봅시다|생각해\s*봅시다|찾아봅시다|비교해\s*봅시다|더하고\s*뺍니다|계산합니다|나타냅니다|이해해\s*봅시다)/.test(
      firstPara
    );
  const restIsCompleteStem =
    !/^\s*\[(?:오른쪽\s*(?:도형|그림)|우측\s*(?:도형|그림)|도형|그림):/.test(restParas) &&
    /[가-힣]{4,}/.test(restParas) &&
    /(?:답하세요|답하시오|구하세요|써넣으세요|봅시다|나타내세요|그리세요|고르세요|찾으세요|\?)\s*$/.test(restParas);
  if (looksLikeInquiryLead && restIsCompleteStem) {
    return { extractedLead: firstPara, restStem: restParas };
  }
  return { extractedLead: null, restStem: trimmed };
}

/**
 * 구버전 잠금 문항(Vision OCR)과 신규 IDML 문항 간 수식 감싸기 차이('$17$개' vs '17개', '$\square$' vs '□', '$\bigcirc$' vs '○')가 있어도
 * 동일한 공통 발문으로 정확히 인식·병합하기 위한 비교용 정규화 함수
 */
function unwrapBalancedImageAlignTags(raw: string): string {
  const openRe = /\[(?:가운데|중앙|이미지\s*정렬|식\s*정렬):/;
  if (!openRe.test(raw)) return raw;
  let cur = raw;
  for (let pass = 0; pass < 4; pass++) {
    const m = openRe.exec(cur);
    if (!m) break;
    let out = "";
    let pos = 0;
    while (pos < cur.length) {
      const mOpen = openRe.exec(cur.slice(pos));
      if (!mOpen) {
        out += cur.slice(pos);
        break;
      }
      const openIdx = pos + mOpen.index;
      const bodyStart = openIdx + mOpen[0].length;
      let depth = 1;
      let closeIdx = -1;
      for (let k = bodyStart; k < cur.length; k++) {
        if (cur[k] === "[") depth++;
        else if (cur[k] === "]") {
          depth--;
          if (depth === 0) {
            closeIdx = k;
            break;
          }
        }
      }
      if (closeIdx < 0) {
        out += cur.slice(pos);
        break;
      }
      out += `${cur.slice(pos, openIdx)} ${cur.slice(bodyStart, closeIdx)} `;
      pos = closeIdx + 1;
    }
    cur = out;
  }
  return cur;
}

export function normalizeStemForComparison(raw: string): string {
  return unwrapBalancedImageAlignTags(String(raw || ""))
    .replace(
      /\[(?:오른쪽\s*(?:도형|그림)|우측\s*(?:도형|그림)|도형|그림)\s*:\s*[^\]]+\]|\[(?:서브번호표시|번호숨김|서브번호숨김|체크박스|번호표시)\]/g,
      " "
    )
    .replace(/\[(?:검은\s*네모|색칠\s*네모)\]|[▪◾]/g, "■")
    .replace(
      /\$\s*\\boxed\{\\phantom\{[0\s]*\}\}\s*\$|\$\s*\\square\s*\$|\\square\b|▢|[▫◽]|\[(?:빈\s*네모|흰\s*네모|작은\s*네모|네모\s*기호|큰\s*빈칸|둥근\s*빈칸|넓은\s*빈칸|큰\s*네모|필기\s*빈칸|필기칸|각도2?|미니\s*그림|인라인\s*그림|작은\s*그림|기호\s*그림)(?:\s*:\s*[^\]]+)?\]/g,
      "□"
    )
    .replace(/\[(?:굵게|볼드|색칠|주황글자|주황색|주황|노랑|빨강|파랑|초록|보라|분홍|(?:색상:)?#[0-9a-fA-F]{3,6}):([^\[\]\n]+)\]/g, "$1")
    .replace(/(?<!\*)\*\*([^\*\n]+?)\*\*(?!\*)/g, "$1")
    .replace(/==([^=\n]+)==/g, "$1")
    .replace(/\$\s*(?:\\bigcirc|○)\s*\$|\\bigcirc\b/g, "○")
    .replace(/\$\s*([0-9]+(?:[.,][0-9]+)?|[A-Za-z]|[ㄱ-ㅎ가-힣]|[+\-=<>×÷])\s*\$/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function scoreRichInlineStemTags(s: string): number {
  let score = 0;
  const figRe = /\[(?:오른쪽\s*(?:도형|그림)|우측\s*(?:도형|그림)|도형|그림):[^\]]+\]/g;
  while (figRe.exec(s) !== null) score += 2;
  const alignRe = /\[(?:가운데|중앙|이미지\s*정렬|식\s*정렬):/g;
  while (alignRe.exec(s) !== null) score++;
  const re =
    /\[(?:각도2?|미니\s*그림|인라인\s*그림|작은\s*그림|기호\s*그림|굵게|볼드|색칠|주황글자|주황색|주황|노랑|빨강|파랑|초록|보라|분홍|(?:색상:)?#[0-9a-fA-F]{3,6}|큰\s*빈칸|둥근\s*빈칸|넓은\s*빈칸)(?::[^\]]*)?\]|▢|==[^=\n]+==|\*\*[^\*\n]+?\*\*/g;
  while (re.exec(s) !== null) score++;
  return score;
}

export function pickRichestStemCandidate(candidates: string[]): string {
  let best = candidates[0] || "";
  let bestScore = scoreRichInlineStemTags(best);
  for (let i = 1; i < candidates.length; i++) {
    const sc = scoreRichInlineStemTags(candidates[i]);
    if (sc > bestScore) {
      best = candidates[i];
      bestScore = sc;
    }
  }
  return best;
}

/** 하단 추가 발문(question_2) 또는 소소문항(①②③) 공통 접두어가 실제 공통 지시문인지 판별 ([식]/[답]/[풀이]/___ 및 '두 수의 차 :' 등 답안 라벨 제외) */
export function isHoistableCommonQuestion2Prefix(raw: string): boolean {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return false;
  if (/_{3,}/.test(trimmed)) return false;
  if (/^\s*(?:\[\s*(?:풀이|식|답|예|설명|이유)\s*\]|(?:풀이|식|답|이유|설명)\s*:)/.test(trimmed)) {
    return false;
  }
  if (/:\s*$/.test(trimmed) && !/(?:다음|아래|같습니다|고르|찾으|써넣|구하|계산|나타내|그리|답하)/.test(trimmed)) {
    return false;
  }
  const plainForHangul = normalizeStemForComparison(trimmed).replace(/\[[^\]]*\]|\$[^$]*\$/g, " ");
  const hangulMatches = plainForHangul.match(/[가-힣]/g);
  return (hangulMatches ? hangulMatches.length : 0) >= 4;
}

/**
 * 소문항((1),(2),(3)) 또는 소소문항((2) 아래 ①,②,③) 텍스트 배열에서
 * 공통 지시문(예: '같은 방법으로 다음 식을 계산하세요.' 또는 '(2) 같은 방법으로 다음 식을 계산하세요.')과 개별 항목 본문을 분리
 */
export function splitSharedInstructionFromTexts(
  members: Array<Pick<PreviewProblem, "sub_num" | "sub_sub_num">>,
  rawTexts: string[]
): {
  sharedPrefix: string;
  remainders: string[];
} {
  const texts = rawTexts.map((t) =>
    String(t || "").replace(/\s*\[(?:서브번호표시|번호숨김|서브번호숨김|체크박스|번호표시)\]\s*/g, " ").trim()
  );
  if (members.length === 0) {
    return { sharedPrefix: "", remainders: [] };
  }
  if (members.length === 1) {
    const p = members[0];
    const sNum = Number(p?.sub_num) || 0;
    const ssNum = Number(p?.sub_sub_num) || 0;
    const txt = texts[0] || "";
    if (txt) {
      if (ssNum >= 1 && ssNum <= 20) {
        const reCircled = new RegExp(`(?:^|\\n|\\s)(${CIRCLED_NUMS[ssNum - 1]})`);
        const mCircled = reCircled.exec(txt);
        if (mCircled) {
          const off = mCircled.index + (mCircled[0].length - mCircled[1].length);
          const pref = txt.slice(0, off).trim();
          if (isHoistableCommonQuestion2Prefix(pref)) {
            return { sharedPrefix: pref, remainders: [txt.slice(off).trim()] };
          }
        }
      }
      if (sNum > 0) {
        const circledAlt = ssNum === 0 && sNum >= 1 && sNum <= 20 ? `|${CIRCLED_NUMS[sNum - 1]}` : "";
        const reSingle = new RegExp(
          `(?:^|\\n|\\s)(\\(\\s*${sNum}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${sNum}\\s*\\]${circledAlt})`
        );
        const mSingle = reSingle.exec(txt);
        if (mSingle) {
          const off = mSingle.index + (mSingle[0].length - mSingle[1].length);
          const pref = txt.slice(0, off).trim();
          if (isHoistableCommonQuestion2Prefix(pref)) {
            return { sharedPrefix: pref, remainders: [txt.slice(off).trim()] };
          }
        }
      }
    }
    return { sharedPrefix: "", remainders: [txt] };
  }

  if (!texts.every((t) => t.length > 0)) {
    return { sharedPrefix: "", remainders: texts };
  }

  const normWs = normalizeStemForComparison;
  const answerGuideLineRe =
    /\r?\n\s*(?:\[\s*(?:풀이|식|답|예|설명|이유)\s*\]|_{3,}|(?:풀이|식|답|이유|설명)\s*:)/;

  // (A) 모든 항목의 텍스트가 동일한 경우 (뒤에 [식]/[답]/___ 필기 가이드 줄이 붙어 있으면 지시문만 끌어올리고 필기칸은 각 항목에 유지)
  const firstNorm = normWs(texts[0] || "");
  if (firstNorm.length > 0 && texts.every((t) => normWs(t) === firstNorm)) {
    const guideSplit = answerGuideLineRe.exec(texts[0]);
    if (guideSplit && guideSplit.index > 0) {
      const head = texts[0].slice(0, guideSplit.index).trim();
      if (isHoistableCommonQuestion2Prefix(head)) {
        const heads = texts.map((t) => {
          const gs = answerGuideLineRe.exec(t);
          return gs ? t.slice(0, gs.index).trim() : head;
        });
        const tails = texts.map((t) => {
          const gs = answerGuideLineRe.exec(t);
          return gs ? t.slice(gs.index).trim() : "";
        });
        return {
          sharedPrefix: pickRichestStemCandidate(heads),
          remainders: tails,
        };
      }
    }
    if (isHoistableCommonQuestion2Prefix(texts[0])) {
      return {
        sharedPrefix: pickRichestStemCandidate(texts),
        remainders: members.map(() => ""),
      };
    }
    return { sharedPrefix: "", remainders: texts };
  }

  // (B-1) 원문자 소소문항(①, ②, ③...) 마커가 있고 그 앞 문장('(2) 같은 방법으로 다음 식을 계산하세요.' 등)이 일치하는 경우
  const circledIndices: number[] = [];
  for (let idx = 0; idx < members.length; idx++) {
    const ssNum = Number(members[idx].sub_sub_num) || 0;
    const cChar = ssNum >= 1 && ssNum <= 20 ? CIRCLED_NUMS[ssNum - 1] : idx < 20 ? CIRCLED_NUMS[idx] : "";
    if (!cChar) {
      circledIndices.push(-1);
      continue;
    }
    const reC = new RegExp(`(?:^|\\n|\\s)(${cChar})`);
    const mC = reC.exec(texts[idx]);
    if (!mC) circledIndices.push(-1);
    else circledIndices.push(mC.index + (mC[0].length - mC[1].length));
  }
  if (circledIndices.every((idx) => idx > 0)) {
    const prefix0 = texts[0].slice(0, circledIndices[0]).trim();
    const prefix0Norm = normWs(prefix0);
    if (
      isHoistableCommonQuestion2Prefix(prefix0) &&
      texts.every((t, i) => normWs(t.slice(0, circledIndices[i])) === prefix0Norm)
    ) {
      const prefixes = texts.map((t, i) => t.slice(0, circledIndices[i]).trim());
      return {
        sharedPrefix: pickRichestStemCandidate(prefixes),
        remainders: texts.map((t, i) => t.slice(circledIndices[i]).trim()),
      };
    }
  }

  // (B-2) 각 소문항 안에 서로 다른 '(1)', '(2)', '(3)' (또는 [방법 1]) 마커가 있고 그 앞 공통 문장이 일치하는 경우
  const distinctSubNums = new Set(members.map((m) => Number(m.sub_num) || 0));
  if (distinctSubNums.size === members.length && !distinctSubNums.has(0)) {
    const subMarkerIndices: number[] = [];
    for (let idx = 0; idx < members.length; idx++) {
      const sNum = Number(members[idx].sub_num) || 0;
      const circled = sNum >= 1 && sNum <= 20 ? `|${CIRCLED_NUMS[sNum - 1]}` : "";
      const re = new RegExp(
        `(?:^|\\n|\\s)(\\(\\s*${sNum}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${sNum}\\s*\\]${circled})`
      );
      const match = re.exec(texts[idx]);
      if (!match) subMarkerIndices.push(-1);
      else subMarkerIndices.push(match.index + (match[0].length - match[1].length));
    }
    if (subMarkerIndices.every((idx) => idx > 0)) {
      const prefix0 = texts[0].slice(0, subMarkerIndices[0]).trim();
      const prefix0Norm = normWs(prefix0);
      if (
        isHoistableCommonQuestion2Prefix(prefix0) &&
        texts.every((t, i) => normWs(t.slice(0, subMarkerIndices[i])) === prefix0Norm)
      ) {
        const prefixes = texts.map((t, i) => t.slice(0, subMarkerIndices[i]).trim());
        return {
          sharedPrefix: pickRichestStemCandidate(prefixes),
          remainders: texts.map((t, i) => t.slice(subMarkerIndices[i]).trim()),
        };
      }
    }
  }

  // (C) 소문항 번호 없이 줄바꿈/마침표 뒤에 개별 식·문장이 이어지는 어절 단위 공통 접두어 병합
  const tokenized = texts.map((t) => {
    const list: Array<{ tok: string; start: number; end: number }> = [];
    const reTok = /\S+/g;
    let m: RegExpExecArray | null;
    while ((m = reTok.exec(t)) !== null) {
      list.push({ tok: m[0], start: m.index, end: m.index + m[0].length });
    }
    return list;
  });
  const minToks = Math.min(...tokenized.map((arr) => arr.length));
  let commonTokCnt = 0;
  while (
    commonTokCnt < minToks &&
    tokenized.every((arr) => normWs(arr[commonTokCnt].tok) === normWs(tokenized[0][commonTokCnt].tok))
  ) {
    const tok0 = tokenized[0][commonTokCnt].tok;
    if (/^(?:_{3,}|\[\s*(?:풀이|식|답|예|설명|이유)\s*\])$/.test(tok0)) break;
    commonTokCnt++;
  }

  if (commonTokCnt > 0) {
    let safeTokCnt = 0;
    for (let k = commonTokCnt - 1; k >= 0; k--) {
      const endPos0 = tokenized[0][k].end;
      const followedByNewlineAll = texts.every((t, idx) =>
        /^[^\S\r\n]*\r?\n/.test(t.slice(tokenized[idx][k].end))
      );
      if (/[.?!…:]$/.test(tokenized[0][k].tok) || followedByNewlineAll) {
        safeTokCnt = k + 1;
        break;
      }
      if (k === commonTokCnt - 1 && tokenized.some((arr) => arr.length === commonTokCnt) && endPos0 >= 8) {
        safeTokCnt = commonTokCnt;
        break;
      }
    }
    if (safeTokCnt > 0) {
      const stemCandidates = texts.map((t, idx) => t.slice(0, tokenized[idx][safeTokCnt - 1].end).trim());
      const stemText = pickRichestStemCandidate(stemCandidates);
      if (isHoistableCommonQuestion2Prefix(stemText)) {
        return {
          sharedPrefix: stemText,
          remainders: texts.map((t, idx) => t.slice(tokenized[idx][safeTokCnt - 1].end).trim()),
        };
      }
    }
  }

  return { sharedPrefix: "", remainders: texts };
}

/** 다중 소문항의 하단 추가 발문(question_2)에서 공통 하단 발문과 소문항별 하단 본문을 분리 */
export function splitCommonQuestion2AndSubPrompts(members: PreviewProblem[]): {
  commonQuestion2: string;
  subQuestion2s: string[];
} {
  const { sharedPrefix, remainders } = splitSharedInstructionFromTexts(
    members,
    members.map((m) => m?.question_2 || "")
  );
  return { commonQuestion2: sharedPrefix, subQuestion2s: remainders };
}

/**
 * 한 슬라이드 구간(PROB_GROUP)에 실제로 묶인 소문항/소소문항 묶음(예: p.8 구간 2의 (2) ①, ②, ③) 기준으로
 * 하단 추가 발문(question_2) 또는 소소문항 발문(subPrompt)의 공통 지시문을 추출합니다.
 */
export function refineSlideUnitSubPrompts(
  entries: Array<{ prob: PreviewProblem; baseSubPrompt: string; ownImages: string[] }>,
  hasSubCards: boolean
): {
  commonQuestion2: string;
  members: Array<{
    prob: PreviewProblem;
    subPrompt: string;
    subQuestion2: string;
    subGroupIntro: string | null;
    ownImages: string[];
  }>;
} {
  if (!hasSubCards || entries.length === 0) {
    return {
      commonQuestion2: "",
      members: entries.map((e) => ({
        prob: e.prob,
        subPrompt: "",
        subQuestion2: e.prob.question_2 || "",
        subGroupIntro: null,
        ownImages: e.ownImages,
      })),
    };
  }

  const unitProbs = entries.map((e) => e.prob);
  const q2Split = splitSharedInstructionFromTexts(
    unitProbs,
    unitProbs.map((p) => p.question_2 || "")
  );
  let unitCommonQ2 = q2Split.sharedPrefix;
  const subQ2s = [...q2Split.remainders];
  const subPrompts = entries.map((e) => e.baseSubPrompt);
  const subGroupIntros: Array<string | null> = entries.map(() => null);

  // question_2가 비어 있고 본문 subPrompt 안에 '(2) 같은 방법으로 다음 식을 계산하세요. ① ...' 처럼 공통 소문항 발문이 반복되는 경우(예: PRO 3-1 1단원 p.8)
  if (!unitCommonQ2 && entries.length >= 2 && subQ2s.every((t) => !t)) {
    const spSplit = splitSharedInstructionFromTexts(unitProbs, subPrompts);
    if (spSplit.sharedPrefix && spSplit.remainders.every((r) => r.length > 0)) {
      unitCommonQ2 = spSplit.sharedPrefix;
      for (let i = 0; i < subPrompts.length; i++) {
        subPrompts[i] = spSplit.remainders[i];
      }
    }
  }

  // 한 슬라이드에 (1)과 (2) ①②③ 이 함께 병합된 경우: 연속된 동일 sub_num 묶음(2개 이상)의 공통 발문을 첫 항목 바로 위에 1회만 출력
  if (!unitCommonQ2 && entries.length >= 3) {
    let start = 0;
    while (start < entries.length) {
      const grpSubNum = Number(unitProbs[start].sub_num) || 0;
      let end = start + 1;
      while (end < entries.length && grpSubNum > 0 && (Number(unitProbs[end].sub_num) || 0) === grpSubNum) {
        end++;
      }
      if (grpSubNum > 0 && end - start >= 2 && (start > 0 || end < entries.length)) {
        const subSliceProbs = unitProbs.slice(start, end);
        const subSliceQ2 = splitSharedInstructionFromTexts(
          subSliceProbs,
          subQ2s.slice(start, end)
        );
        if (subSliceQ2.sharedPrefix) {
          subGroupIntros[start] = subSliceQ2.sharedPrefix;
          for (let k = start; k < end; k++) {
            subQ2s[k] = subSliceQ2.remainders[k - start];
          }
        } else if (subQ2s.slice(start, end).every((t) => !t)) {
          const subSliceSp = splitSharedInstructionFromTexts(
            subSliceProbs,
            subPrompts.slice(start, end)
          );
          if (subSliceSp.sharedPrefix && subSliceSp.remainders.every((r) => r.length > 0)) {
            subGroupIntros[start] = subSliceSp.sharedPrefix;
            for (let k = start; k < end; k++) {
              subPrompts[k] = subSliceSp.remainders[k - start];
            }
          }
        }
      }
      start = end;
    }
  }

  return {
    commonQuestion2: unitCommonQ2,
    members: entries.map((e, i) => ({
      prob: e.prob,
      subPrompt: subPrompts[i],
      subQuestion2: subQ2s[i],
      subGroupIntro: subGroupIntros[i],
      ownImages: e.ownImages,
    })),
  };
}

export function extractMemberOwnTextAfterCommonStem(
  rawQuestion: string,
  commonStem: string
): { subTopic: string | null; ownText: string } {
  const rawStr = String(rawQuestion || "");
  const hadForceMarker = /\[서브번호표시\]/.test(rawStr);
  const cleaned = rawStr.replace(/\s*\[(?:서브번호표시|번호숨김|서브번호숨김|체크박스|번호표시)\]\s*/g, " ").trim();
  const { subTopic, restText } = extractLeadingSubTopicHeader(cleaned);
  const rest = restText.trim();
  const stem = commonStem.trim();
  const withMarkerIfNeeded = (txt: string) =>
    hadForceMarker && !/\[서브번호표시\]/.test(txt) && !/\[서브번호표시\]/.test(stem)
      ? txt
        ? `${txt} [서브번호표시]`
        : "[서브번호표시]"
      : txt;
  if (!stem || !rest) {
    return { subTopic, ownText: withMarkerIfNeeded(rest) };
  }
  const normRest = normalizeStemForComparison(rest);
  const normStem = normalizeStemForComparison(stem);
  if (normRest === normStem) {
    return { subTopic, ownText: withMarkerIfNeeded("") };
  }
  if (rest.startsWith(stem)) {
    return { subTopic, ownText: withMarkerIfNeeded(rest.slice(stem.length).trim()) };
  }
  const stemToks = (stem.match(/\S+/g) || []).map((t) => normalizeStemForComparison(t));
  const restTokMatches: Array<{ norm: string; end: number }> = [];
  const reTok = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = reTok.exec(rest)) !== null) {
    restTokMatches.push({
      norm: normalizeStemForComparison(m[0]),
      end: m.index + m[0].length,
    });
  }
  if (
    stemToks.length > 0 &&
    restTokMatches.length >= stemToks.length &&
    stemToks.every((st, idx) => restTokMatches[idx].norm === st)
  ) {
    const cutEnd = restTokMatches[stemToks.length - 1].end;
    return { subTopic, ownText: withMarkerIfNeeded(rest.slice(cutEnd).trim()) };
  }
  return { subTopic, ownText: withMarkerIfNeeded(rest) };
}

export function buildCombinedMemberQuestion(
  commonStem: string,
  ownSubText: string,
  subNum: number,
  subTopic?: string | null
): string {
  const stemTrim = commonStem.trim();
  const ownTrim = ownSubText.trim();
  let body = "";
  if (stemTrim && ownTrim) {
    const cleanOwnForCheck = ownTrim.replace(/^\s*(?:\[(?:서브번호표시|번호숨김|서브번호숨김|체크박스|번호표시)\]\s*)+/, "");
    const hasLeadingMarker =
      /^(?:\(\s*\d{1,2}\s*\)|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]|\[\s*(?:방법|규칙|단계|조건)\s*\d+\s*\])/.test(
        cleanOwnForCheck
      );
    const markedOwn =
      !hasLeadingMarker && subNum > 0 && cleanOwnForCheck.length > 0 ? `(${subNum}) ${ownTrim}` : ownTrim;
    body = `${stemTrim}\n${markedOwn}`;
  } else if (stemTrim) {
    body = stemTrim;
  } else {
    body = ownTrim;
  }
  return subTopic ? (body ? `${subTopic}\n${body}` : subTopic) : body;
}

/** 다중 소문항(예: 1(1),(2) 또는 22(1)~(3))에서 공통 발문과 소문항별 발문을 분리 */
export function splitCommonStemAndSubPrompts(members: PreviewProblem[]): {
  extractedSubTopic: string | null;
  commonStem: string;
  subPrompts: string[];
  commonQuestion2: string;
  subQuestion2s: string[];
  sharedImages: string[];
  ownImagesList: string[][];
} {
  const { commonQuestion2, subQuestion2s } = splitCommonQuestion2AndSubPrompts(members);
  const cleanedQuestions = members.map((m) =>
    extractLeadingSubTopicHeader(
      String(m?.question || "").replace(/\s*\[(?:서브번호표시|번호숨김|서브번호숨김|체크박스|번호표시)\]\s*/g, " ").trim()
    )
  );
  const extractedSubTopic = cleanedQuestions.find((c) => Boolean(c.subTopic))?.subTopic || null;

  if (members.length <= 1) {
    const p = members[0];
    const sNum = Number(p?.sub_num) || 0;
    const hasShared1 = Boolean(
      p?.is_shared_stem && !p?.image_box?.user_detached_shared && p?.image_url && sNum > 0
    );
    const hasShared2 = Boolean(
      p?.is_shared_stem_2 && !p?.image_2_box?.user_detached_shared && p?.image_2_url && sNum > 0
    );
    const singleShared = Array.from(
      new Set([hasShared1 ? p?.image_url : null, hasShared2 ? p?.image_2_url : null].filter(Boolean) as string[])
    );
    const imgs = orderDualOwnImagesForProb(
      p,
      [!hasShared1 ? p?.image_url : null, !hasShared2 ? p?.image_2_url : null].filter(Boolean) as string[]
    );
    const qText = cleanedQuestions[0]?.restText || p?.question || "";
    if (sNum > 0) {
      const reSingle = new RegExp(`(?:^|\\n|\\s)(\\(\\s*${sNum}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${sNum}\\s*\\])`);
      const mSingle = reSingle.exec(qText);
      if (mSingle) {
        const off = mSingle.index + (mSingle[0].length - mSingle[1].length);
        return {
          extractedSubTopic,
          commonStem: qText.slice(0, off).trim(),
          subPrompts: [qText.slice(off).trim()],
          commonQuestion2,
          subQuestion2s,
          sharedImages: singleShared,
          ownImagesList: [imgs],
        };
      }
      if (imgs.length > 0 || singleShared.length > 0 || Boolean(commonQuestion2)) {
        return {
          extractedSubTopic,
          commonStem: qText,
          subPrompts: [`(${sNum})`],
          commonQuestion2,
          subQuestion2s,
          sharedImages: singleShared,
          ownImagesList: [imgs],
        };
      }
    }
    return {
      extractedSubTopic,
      commonStem: qText,
      subPrompts: [""],
      commonQuestion2: "",
      subQuestion2s,
      sharedImages: [],
      ownImagesList: [
        orderDualOwnImagesForProb(p, [p?.image_url, p?.image_2_url].filter(Boolean) as string[]),
      ],
    };
  }

  const nonEmptyImg1 = members.map((m) => m.image_url).filter(Boolean) as string[];
  const distinctImg1 = Array.from(new Set(nonEmptyImg1));
  const anyDetached1 = members.some((m) => Boolean(m?.image_box?.user_detached_shared));
  const explicitShared1 = members.find(
    (m) => Boolean(m?.is_shared_stem && !m?.image_box?.user_detached_shared && m?.image_url)
  );
  const firstImg1 = members[0]?.image_url || null;
  const allSameFirstImg = Boolean(firstImg1 && !anyDetached1 && members.every((m) => m.image_url === firstImg1));

  // 형제 소문항들이 모두 동일 상단 Y대역(공통 도식)에 is_shared_stem=true 로 걸려 있으나 일부 소문항에서 좌·우 조각으로 나뉘어 크롭된 경우(예: WB 3단원 p.48 1(1),(2)),
  // 가장 넓게 통합 크롭된 대표 이미지를 sharedImg1 로 채택하고 동일 Y대역의 분할 조각들은 개별 소문항 이미지에서 자동 제외합니다.
  const sharedBandCoveredUrls = new Set<string>();
  let bandUnifiedSharedImg1: string | null = null;
  if (!anyDetached1 && distinctImg1.length > 1 && nonEmptyImg1.length === members.length) {
    const allExplicitSharedWithBox = members.every((m) => {
      const b = m?.image_box;
      return (
        Boolean((m?.is_shared_stem || b?.is_shared_stem) && m?.image_url) &&
        Number.isFinite(Number(b?.y1)) &&
        Number.isFinite(Number(b?.y2))
      );
    });
    if (allExplicitSharedWithBox) {
      const refY1 = Number(members[0]?.image_box?.y1);
      const refY2 = Number(members[0]?.image_box?.y2);
      const sameYBand = members.every((m) => {
        const b = m.image_box!;
        return Math.abs(Number(b.y1) - refY1) <= 14 && Math.abs(Number(b.y2) - refY2) <= 14;
      });
      if (sameYBand) {
        let widestW = -1;
        for (const m of members) {
          const b = m.image_box!;
          const w = Number(b.width) || Math.max(0, Number(b.x2) - Number(b.x1));
          if (m.image_url && w > widestW) {
            widestW = w;
            bandUnifiedSharedImg1 = m.image_url;
          }
        }
        if (bandUnifiedSharedImg1) {
          for (const m of members) {
            if (m.image_url) sharedBandCoveredUrls.add(m.image_url);
            const b2 = m.image_2_box;
            if (
              m.image_2_url &&
              Boolean(m.is_shared_stem_2 || b2?.is_shared_stem) &&
              Number.isFinite(Number(b2?.y1)) &&
              Number.isFinite(Number(b2?.y2)) &&
              Math.abs(Number(b2!.y1) - refY1) <= 14 &&
              Math.abs(Number(b2!.y2) - refY2) <= 14
            ) {
              sharedBandCoveredUrls.add(m.image_2_url);
            }
          }
        }
      }
    }
  }

  const sharedImg1 =
    !anyDetached1 && nonEmptyImg1.length >= 2
      ? distinctImg1.length === 1
        ? allSameFirstImg
          ? firstImg1
          : explicitShared1?.image_url || null
        : bandUnifiedSharedImg1
      : null;

  const nonEmptyImg2 = members.map((m) => m.image_2_url).filter(Boolean) as string[];
  const distinctImg2 = Array.from(new Set(nonEmptyImg2));
  const anyDetached2 = members.some((m) => Boolean(m?.image_2_box?.user_detached_shared));
  const explicitShared2 = members.find(
    (m) => Boolean(m?.is_shared_stem_2 && !m?.image_2_box?.user_detached_shared && m?.image_2_url)
  );
  const firstImg2 = members[0]?.image_2_url || null;
  const allSameSecondImg = Boolean(
    firstImg2 && sharedImg1 && !anyDetached2 && members.every((m) => m.image_2_url === firstImg2)
  );
  const sharedImg2 =
    !anyDetached2 && distinctImg2.length === 1 && nonEmptyImg2.length >= 2 && !sharedBandCoveredUrls.has(distinctImg2[0])
      ? allSameSecondImg
        ? firstImg2
        : explicitShared2?.image_2_url || null
      : null;

  const sharedImages = Array.from(new Set([sharedImg1, sharedImg2].filter(Boolean) as string[]));
  const sharedSet = new Set([...sharedImages, ...Array.from(sharedBandCoveredUrls)]);
  const ownImagesList = members.map((m) => {
    const out: string[] = [];
    if (m.image_url && !sharedSet.has(m.image_url)) {
      out.push(m.image_url);
    }
    if (m.image_2_url && !sharedSet.has(m.image_2_url)) {
      out.push(m.image_2_url);
    }
    return orderDualOwnImagesForProb(m, out);
  });

  const effectiveSubQ2s = [...subQuestion2s];
  const promoteQ2SubPrompts = (rawSubPrompts: string[]): { prompts: string[]; subQ2s: string[] } => {
    if (sharedImages.length === 0 || Boolean(commonQuestion2)) {
      return { prompts: rawSubPrompts, subQ2s: effectiveSubQ2s };
    }
    const nextPrompts = [...rawSubPrompts];
    const nextQ2s = [...effectiveSubQ2s];
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      if (m?.image_2_box?.q2_between_images === false) continue;
      const sNum = Number(m?.sub_num) || 0;
      const curSp = String(nextPrompts[i] || "").trim();
      const curQ2 = String(nextQ2s[i] || "").trim();
      if (
        sNum > 0 &&
        (!curSp || /^\(\s*\d+\s*\)$/.test(curSp)) &&
        new RegExp(`^\\(\\s*${sNum}\\s*\\)\\s*\\S`).test(curQ2)
      ) {
        nextPrompts[i] = curQ2;
        nextQ2s[i] = "";
      }
    }
    return { prompts: nextPrompts, subQ2s: nextQ2s };
  };

  const texts = cleanedQuestions.map((c) => c.restText.trim());
  const normWs = normalizeStemForComparison;

  // (A) 모든 소문항의 텍스트가 공백 정규화 기준 완전히 동일한 경우 (예: 각 소문항 본문이 개별 이미지로 크롭된 워크북 p.7 확인2):
  //     두 문장으로 이루어진 공통 발문이라도 중간 마침표에서 잘리지 않고 전체가 메인 발문으로 병합됩니다.
  const firstNorm = normWs(texts[0] || "");
  if (firstNorm.length > 0 && texts.every((t) => normWs(t) === firstNorm)) {
    const promoted = promoteQ2SubPrompts(members.map((m, idx) => `(${m.sub_num || idx + 1})`));
    return {
      extractedSubTopic,
      commonStem: pickRichestStemCandidate(texts),
      subPrompts: promoted.prompts,
      commonQuestion2,
      subQuestion2s: promoted.subQ2s,
      sharedImages,
      ownImagesList,
    };
  }

  // (B) 모든 소문항 텍스트 안에 '(1)', '(2)' 마커가 존재하는 경우 (줄바꿈 vs 공백 차이가 있어도 공통 발문 병합)
  const markerIndices: number[] = [];
  for (let idx = 0; idx < members.length; idx++) {
    const m = members[idx];
    const qText = texts[idx];
    const sNum = Number(m.sub_num) || 0;
    if (sNum <= 0) {
      markerIndices.push(-1);
      continue;
    }
    const re = new RegExp(`(?:^|\\n|\\s)(\\(\\s*${sNum}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${sNum}\\s*\\])`);
    const match = re.exec(qText);
    if (!match) {
      markerIndices.push(-1);
    } else {
      const offset = match.index + (match[0].length - match[1].length);
      markerIndices.push(offset);
    }
  }

  if (markerIndices.every((idx) => idx >= 0)) {
    const prefix0 = texts[0].slice(0, markerIndices[0]).trim();
    const prefix0Norm = normWs(prefix0);
    const allSharePrefix =
      (prefix0Norm.length === 0 || prefix0Norm.length >= 4) &&
      texts.every((qText, i) => normWs(qText.slice(0, markerIndices[i])) === prefix0Norm);
    if (allSharePrefix) {
      const prefixes = texts.map((qText, i) => qText.slice(0, markerIndices[i]).trim());
      const promoted = promoteQ2SubPrompts(texts.map((qText, i) => qText.slice(markerIndices[i]).trim()));
      return {
        extractedSubTopic,
        commonStem: pickRichestStemCandidate(prefixes),
        subPrompts: promoted.prompts,
        commonQuestion2,
        subQuestion2s: promoted.subQ2s,
        sharedImages,
        ownImagesList,
      };
    }
  }

  // (C) 어절 단위(줄바꿈/공백 불일치 내성) 공통 접두어 병합:
  //     '물음에 답하세요.' 또는 '사람의 수에 따른 식을 쓰고...' 마지막 문장이 마침표로 끝났을 때
  //     이전 문장의 '. '로 거꾸로 되돌아가 문장이 쪼개지는 현상을 방지합니다.
  const tokenized = texts.map((t) => {
    const list: Array<{ tok: string; start: number; end: number }> = [];
    const reTok = /\S+/g;
    let m: RegExpExecArray | null;
    while ((m = reTok.exec(t)) !== null) {
      list.push({ tok: m[0], start: m.index, end: m.index + m[0].length });
    }
    return list;
  });
  const minToks = Math.min(...tokenized.map((arr) => arr.length));
  let commonTokCnt = 0;
  while (
    commonTokCnt < minToks &&
    tokenized.every((arr) => normWs(arr[commonTokCnt].tok) === normWs(tokenized[0][commonTokCnt].tok))
  ) {
    commonTokCnt++;
  }

  if (commonTokCnt > 0) {
    let safeTokCnt = 0;
    const lastCommonTok = tokenized[0][commonTokCnt - 1].tok;
    const oneIsFullPrefix = tokenized.some((arr) => arr.length === commonTokCnt);
    if (oneIsFullPrefix || /[.?!…:]$/.test(lastCommonTok)) {
      safeTokCnt = commonTokCnt;
    } else {
      for (let k = commonTokCnt - 1; k >= 0; k--) {
        if (/[.?!…:]$/.test(tokenized[0][k].tok)) {
          safeTokCnt = k + 1;
          break;
        }
      }
      if (safeTokCnt === 0) {
        const rawCandidate = texts[0].slice(0, tokenized[0][commonTokCnt - 1].end).trim();
        const visibleCandidate = rawCandidate
          .replace(/\[(?:미니\s*그림|인라인\s*그림|작은\s*그림|기호\s*그림|도형):[^\[\]]+\]/g, "□")
          .replace(/\[(?:각도2?(?::[^\[\]]+)?|큰\s*빈칸(?::[^\[\]]+)?|둥근\s*빈칸(?::[^\[\]]+)?|넓은\s*빈칸(?::[^\[\]]+)?)\]/g, "□")
          .trim();
        if (commonTokCnt >= 3 && visibleCandidate.length >= 16) {
          safeTokCnt = commonTokCnt;
        }
      }
    }

    if (safeTokCnt > 0) {
      const stemCandidates = texts.map((t, idx) => t.slice(0, tokenized[idx][safeTokCnt - 1].end).trim());
      const stemText = pickRichestStemCandidate(stemCandidates);
      if (stemText.length >= 4) {
        const promoted = promoteQ2SubPrompts(
          texts.map((t, idx) => {
            const cutPos = tokenized[idx][safeTokCnt - 1].end;
            const rest = t.slice(cutPos).trim();
            if (rest) return rest;
            return ownImagesList[idx].length > 0 ? "" : `(${members[idx].sub_num || idx + 1})`;
          })
        );
        return {
          extractedSubTopic,
          commonStem: stemText,
          subPrompts: promoted.prompts,
          commonQuestion2,
          subQuestion2s: promoted.subQ2s,
          sharedImages,
          ownImagesList,
        };
      }
    }
  }

  // (D) 첫 소문항(예: Q(1))의 상단 question 에만 공통 발문이 적혀 있고 나머지 형제 소문항(Q(2) 등)의 상단 question 은 비어 있으며,
  //     첫 소문항이 하단 추가 발문(question_2)에 자체 소문항 발문(예: '(1) ...')을 이미 가지고 있는 경우:
  //     첫 소문항의 상단 question 을 그룹 전체의 검은색 상단 공통발문(commonStem)으로 승격합니다.
  if (
    texts.length >= 2 &&
    texts[0].length >= 4 &&
    texts.slice(1).every((t) => t.length === 0) &&
    !/^(?:\(\s*\d{1,2}\s*\)|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]|\[\s*(?:방법|규칙|단계|조건)\s*\d+\s*\])/.test(texts[0]) &&
    String(members[0]?.question_2 || "").trim().length > 0 &&
    members.slice(1).every(
      (m, idx) => String(m?.question_2 || "").trim().length > 0 || ownImagesList[idx + 1].length > 0
    )
  ) {
    const promoted = promoteQ2SubPrompts(members.map((m, idx) => `(${m.sub_num || idx + 1})`));
    return {
      extractedSubTopic,
      commonStem: texts[0],
      subPrompts: promoted.prompts,
      commonQuestion2,
      subQuestion2s: promoted.subQ2s,
      sharedImages,
      ownImagesList,
    };
  }

  return {
    extractedSubTopic,
    commonStem: "",
    subPrompts: texts.map((t, idx) => {
      const sNum = Number(members[idx]?.sub_num) || 0;
      const ssNum = Number(members[idx]?.sub_sub_num) || 0;
      const hideSub =
        /\[서브번호숨김\]/.test(members[idx]?.question || "") ||
        /\[서브번호숨김\]/.test(members[idx]?.question_2 || "");
      if (!t) return sNum > 0 && !hideSub && ownImagesList[idx].length === 0 ? `(${sNum})` : "";
      if (hideSub) {
        return t.replace(/^\(\s*\d{1,2}\s*\)\s*/, "");
      }
      if (
        sNum > 0 &&
        ssNum === 0 &&
        !/^(?:\(\s*\d{1,2}\s*\)|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]|\[\s*(?:방법|규칙|단계|조건)\s*\d+\s*\])/.test(t)
      ) {
        return `(${sNum}) ${t}`;
      }
      return t;
    }),
    commonQuestion2,
    subQuestion2s,
    sharedImages,
    ownImagesList,
  };
}

export function bandName(idx: number, total: number): string {
  if (total === 1) return "전체";
  if (total === 2) return idx === 0 ? "상단" : "하단";
  if (total === 3) return idx === 0 ? "상단" : idx === 1 ? "중단" : "하단";
  return `구간 ${idx + 1}`;
}

export function sortClientPreviewProblems(list: PreviewProblem[]): PreviewProblem[] {
  return [...list].sort((a, b) => {
    const pA = Number(a.page_number) || 9999;
    const pB = Number(b.page_number) || 9999;
    if (pA !== pB) return pA - pB;

    const soA = Number(a.sort_order) || 0;
    const soB = Number(b.sort_order) || 0;
    if (soA > 0 && soB > 0 && soA !== soB) return soA - soB;

    const qA = String(a.question_number ?? "").trim().replace(/-0$/, "");
    const qB = String(b.question_number ?? "").trim().replace(/-0$/, "");
    const qCmp = qA.localeCompare(qB, "ko", { numeric: true });
    if (qCmp !== 0) return qCmp;

    const sA = Number(a.sub_num) || 0;
    const sB = Number(b.sub_num) || 0;
    if (sA !== sB) return sA - sB;

    return (Number(a.sub_sub_num) || 0) - (Number(b.sub_sub_num) || 0);
  });
}

/**
 * 전자칠판 비문항 노출 여부 판별:
 * - 개별 숨김(np.is_hidden === true) 항목은 숨김
 * - 상단 비문항 유형별 On/Off 스위치(npVisibility)에 따라 즉시 표시/숨김 제어
 */
export function isVisibleBoardNonProblem(np: PreviewNonProblem, npVisibility: NpVisibilityMap): boolean {
  if (np.is_hidden) return false;
  const cat = classifyNonProblemCategory(np);
  return Boolean(npVisibility[cat]);
}

export function isNumberedSubTopicText(txt: string): boolean {
  return /^\s*\d{1,2}\)\s+\S/.test(String(txt || ""));
}

/**
 * '(1) 본문...', '(2) 같은 방법으로...', '① 910 + ...' 처럼 선두 번호 마커가 있는 문장을
 * [고정폭 번호 열 + 본문 열]로 분리하여 여러 줄 줄바꿈 시에도 본문 시작선이 정확히 맞는 내어쓰기(hanging indent)를 적용합니다.
 */
export function splitLeadingHangMarker(
  rawText: string
): { kind: "paren" | "circled"; marker: string; rest: string } | null {
  const src = String(rawText || "").trim();
  if (!src) return null;
  const mParen = src.match(/^(\(\s*\d{1,2}\s*\))(?:\s+|(?=[0-9$+\-×÷\\\[가-힣]))([\s\S]+)$/);
  if (mParen) {
    const rest = mParen[2].trimStart();
    if (rest && !/^(?:과|와|에서|의|처럼|을|를|은|는|이|가|이나)(?:\s|,|\.|$)/.test(rest)) {
      return {
        kind: "paren",
        marker: mParen[1].replace(/\s+/g, ""),
        rest,
      };
    }
  }
  const mCircled = src.match(/^([①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳])\s*([\s\S]+)$/);
  if (mCircled) {
    const rest = mCircled[2].trimStart();
    if (rest) {
      return {
        kind: "circled",
        marker: mCircled[1],
        rest,
      };
    }
  }
  return null;
}

export function shouldPlaceQuestion2BetweenImages(
  prob:
    | {
        image_url?: string | null;
        image_2_url?: string | null;
        image_box?: Record<string, any> | null;
        image_2_box?: Record<string, any> | null;
        is_shared_stem?: boolean;
        is_shared_stem_2?: boolean;
      }
    | null
    | undefined,
  rawQ2: string | null | undefined
): boolean {
  const q2 = String(rawQ2 || "").trim();
  if (!q2 || !prob?.image_url || !prob?.image_2_url) return false;
  const b2 = prob.image_2_box;
  if (b2 && typeof b2.q2_between_images === "boolean") {
    return b2.q2_between_images;
  }
  if (/^(?:_{3,}|\[\s*(?:풀이|식|답|예|설명|이유)\s*\]|(?:풀이|식|답|이유|설명)\s*:)/.test(q2)) {
    return false;
  }
  if (
    /^(?:\(\s*\d{1,2}\s*\)|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]|\[\s*(?:방법|규칙|단계|조건)\s*\d+\s*\])/.test(
      q2
    )
  ) {
    return true;
  }
  const b1 = prob.image_box;
  if (
    Boolean(prob.is_shared_stem || b1?.is_shared_stem) &&
    !Boolean(prob.is_shared_stem_2 || b2?.is_shared_stem)
  ) {
    return true;
  }
  const y1End = Number(b1?.y2);
  const y2Start = Number(b2?.y1);
  if (Number.isFinite(y1End) && Number.isFinite(y2Start) && y2Start - y1End >= 18) {
    return true;
  }
  return false;
}

export function shouldPlaceDualImagesHorizontally(
  prob:
    | {
        question?: string | null;
        question_2?: string | null;
        image_url?: string | null;
        image_2_url?: string | null;
        image_box?: Record<string, any> | null;
        image_2_box?: Record<string, any> | null;
        is_shared_stem?: boolean;
        is_shared_stem_2?: boolean;
      }
    | null
    | undefined
): boolean {
  if (!prob?.image_url || !prob?.image_2_url) return false;
  const b2 = prob.image_2_box;
  if (b2?.dual_image_layout === "row") return true;
  if (b2?.dual_image_layout === "col") return false;
  if (/\[가로그림\]/.test(prob.question || "") || /\[가로그림\]/.test(prob.question_2 || "")) {
    return true;
  }
  if (/\[세로그림\]/.test(prob.question || "") || /\[세로그림\]/.test(prob.question_2 || "")) {
    return false;
  }
  const b1 = prob.image_box;
  if (
    Boolean(prob.is_shared_stem || b1?.is_shared_stem) ||
    Boolean(prob.is_shared_stem_2 || b2?.is_shared_stem)
  ) {
    return false;
  }
  const x1a = Number(b1?.x1);
  const y1a = Number(b1?.y1);
  const x2a = Number(b1?.x2);
  const y2a = Number(b1?.y2);
  const x1b = Number(b2?.x1);
  const y1b = Number(b2?.y1);
  const x2b = Number(b2?.x2);
  const y2b = Number(b2?.y2);
  if (
    [x1a, y1a, x2a, y2a, x1b, y1b, x2b, y2b].every((v) => Number.isFinite(v)) &&
    (!b1?.page || !b2?.page || String(b1.page) === String(b2.page))
  ) {
    const h1 = y2a - y1a;
    const h2 = y2b - y1b;
    const iy = Math.min(y2a, y2b) - Math.max(y1a, y1b);
    const ix = Math.min(x2a, x2b) - Math.max(x1a, x1b);
    if (h1 >= 16 && h2 >= 16 && iy >= 0.55 * Math.min(h1, h2) && ix <= 4) {
      return true;
    }
  }
  return false;
}

export function getDualImagesGapPx(
  prob:
    | {
        image_box?: Record<string, any> | null;
        image_2_box?: Record<string, any> | null;
      }
    | null
    | undefined
): number {
  const customGap = Number(prob?.image_2_box?.dual_image_gap_px);
  if (Number.isFinite(customGap) && customGap >= 8 && customGap <= 320) {
    return Math.round(customGap);
  }
  const b1 = prob?.image_box;
  const b2 = prob?.image_2_box;
  const x1a = Number(b1?.x1);
  const x2a = Number(b1?.x2);
  const x1b = Number(b2?.x1);
  const x2b = Number(b2?.x2);
  if ([x1a, x2a, x1b, x2b].every((v) => Number.isFinite(v))) {
    const hGapPt = Math.max(x1a, x1b) - Math.min(x2a, x2b);
    if (hGapPt >= 60) {
      return Math.round(Math.min(180, Math.max(48, hGapPt * 1.15)));
    }
  }
  return 56;
}

export function orderDualOwnImagesForProb(
  prob:
    | {
        question?: string | null;
        question_2?: string | null;
        image_url?: string | null;
        image_2_url?: string | null;
        image_box?: Record<string, any> | null;
        image_2_box?: Record<string, any> | null;
        is_shared_stem?: boolean;
        is_shared_stem_2?: boolean;
      }
    | null
    | undefined,
  imgs: string[]
): string[] {
  if (
    imgs.length !== 2 ||
    !prob ||
    imgs[0] !== prob.image_url ||
    imgs[1] !== prob.image_2_url ||
    prob.image_2_box?.user_ordered_dual ||
    !shouldPlaceDualImagesHorizontally(prob)
  ) {
    return imgs;
  }
  const x1a = Number(prob.image_box?.x1);
  const x1b = Number(prob.image_2_box?.x1);
  if (Number.isFinite(x1a) && Number.isFinite(x1b) && x1a > x1b + 12) {
    return [imgs[1], imgs[0]];
  }
  return imgs;
}

export function normalizeLeadForDedup(raw: string): string {
  return normalizeStemForComparison(
    String(raw || "")
      .replace(
        /\[(?:주황글자|주황색|주황|색칠|노랑|빨강|파랑|초록|보라|분홍|굵게|볼드|(?:색상:)?#[0-9a-fA-F]{3,6}):([^\[\]]*)\]/g,
        "$1"
      )
      .replace(/^\s*[★☆✦✧❖•·▶▷◆◇]+\s*/, "")
  );
}

export function unitToItemKeys(u: LogicalUnit): string[] {
  if (u.kind === "NON_PROB_BLOCK") {
    return [`np:${u.np.non_problem_id}`];
  }
  return u.members.map((m) => `prob:${m.prob.question_id}`);
}

/**
 * A4 세로 1쪽을 오직 상·하 방향(100% 가로 풀폭)으로만 분할합니다.
 * - 좌·우 세로 2분할/3분할(칼럼 쪼개기)은 어떤 쪽에서도 절대 사용하지 않습니다.
 * - 한 화면 안에서 스크롤을 내려야 다음 문제나 도전 힌트가 나오는 일이 없도록,
 *   그림이 있는 문항·다중 소문항·비문항(개념노트/도전힌트)은 기본 모드(auto_band)에서 각각 독립된 가로 화면 1장씩 배정합니다.
 * - 검수자/선생님이 수동으로 분할·병합한 customSlidePlan(string[][])이 있으면 해당 구간 구성을 최우선 적용합니다.
 */
export function buildLandscapeSlidesForPage(
  pageNumber: number,
  pageProblems: PreviewProblem[],
  pageNonProblems: PreviewNonProblem[],
  splitMode: SplitMode,
  npVisibility: NpVisibilityMap,
  customSlidePlan?: string[][] | null
): LandscapeSlide[] {
  type StreamEntry =
    | { type: "PROB_RAW_GROUP"; sortOrder: number; qnum: string; members: PreviewProblem[] }
    | { type: "NP_RAW"; sortOrder: number; np: PreviewNonProblem };

  type AtomicSlideItem =
    | { kind: "NP"; key: string; unit: Extract<LogicalUnit, { kind: "NON_PROB_BLOCK" }> }
    | {
        kind: "PROB_MEMBER";
        key: string;
        probGroupIdx: number;
        qnum: string;
        hideBadge: boolean;
        checkboxBadge: boolean;
        corner: string;
        sortOrder: number;
        subTopicRibbon: string | null;
        inquiryLead: string | null;
        cleanCommonStem: string;
        commonQuestion2: string;
        sharedImages: string[];
        prob: PreviewProblem;
        subPrompt: string;
        subQuestion2: string;
        ownImages: string[];
      };

  const probGroups: Array<{ sortOrder: number; qnum: string; seenSubs: Set<string>; members: PreviewProblem[] }> = [];
  for (const pr of pageProblems) {
    const qn = String(pr.question_number || "").trim();
    const subKey = `${pr.sub_num || 0}:${pr.sub_sub_num || 0}`;
    const last = probGroups[probGroups.length - 1];
    if (
      last &&
      last.qnum === qn &&
      (last.members[0]?.sub_num || 0) > 0 &&
      (pr.sub_num || 0) > 0 &&
      !last.seenSubs.has(subKey)
    ) {
      last.members.push(pr);
      last.seenSubs.add(subKey);
    } else {
      probGroups.push({
        sortOrder: pr.sort_order || (probGroups.length + 1) * 10,
        qnum: qn,
        seenSubs: new Set([subKey]),
        members: [pr],
      });
    }
  }

  const resolveNpSortOrder = (np: PreviewNonProblem): number => {
    if (np.sort_order && np.sort_order > 0 && np.sort_order < 900) {
      return np.sort_order;
    }
    if (String(np.block_type || "").toUpperCase() === "LEARNING_GOAL") {
      const relQ = String(np.related_question_number || "").trim();
      if (relQ) {
        const matchedGrp = probGroups.find((g) => g.qnum === relQ);
        if (matchedGrp) return Math.max(1, matchedGrp.sortOrder - 2);
      }
      return 1;
    }
    return 900;
  };

  const stream: StreamEntry[] = [
    ...probGroups.map((g) => ({ type: "PROB_RAW_GROUP" as const, sortOrder: g.sortOrder, qnum: g.qnum, members: g.members })),
    ...pageNonProblems.map((np) => ({ type: "NP_RAW" as const, sortOrder: resolveNpSortOrder(np), np })),
  ].sort((a, b) => a.sortOrder - b.sortOrder);

  const units: LogicalUnit[] = [];
  const atomicByKey = new Map<string, AtomicSlideItem>();
  const orderedAtomicKeys: string[] = [];
  let probGroupCounter = 0;
  let pendingGoal: string | null = null;
  let pendingGoalNp: PreviewNonProblem | null = null;
  const goalsByRelQ = new Map<string, string>();
  const activeQnumsOnPage = new Set(probGroups.map((g) => g.qnum));

  const partitionHeaderAndLead = (
    candidates: Array<string | null | undefined>,
    rawCommonStem: string
  ): { subTopicRibbon: string | null; inquiryLead: string | null; cleanCommonStem: string } => {
    const subTopics: string[] = [];
    const proseLeads: string[] = [];
    const normCommon = normalizeStemForComparison(rawCommonStem);
    const normCommonLead = normalizeLeadForDedup(rawCommonStem);
    for (const raw of candidates) {
      const g = String(raw || "").trim();
      const normG = normalizeStemForComparison(g);
      const normLeadG = normalizeLeadForDedup(g);
      if (!g || normG === normCommon || (normLeadG && normLeadG === normCommonLead)) continue;
      if (isNumberedSubTopicText(g)) {
        if (!subTopics.some((st) => normalizeStemForComparison(st) === normG)) subTopics.push(g);
      } else {
        const dupIdx = proseLeads.findIndex((pl) => normalizeLeadForDedup(pl) === normLeadG);
        if (dupIdx >= 0) {
          proseLeads[dupIdx] = pickRichestStemCandidate([proseLeads[dupIdx], g]);
        } else {
          proseLeads.push(g);
        }
      }
    }
    const { extractedLead, restStem } = splitInquiryLeadFromCommonStem(rawCommonStem, proseLeads.length > 0);
    if (extractedLead) {
      const normExt = normalizeLeadForDedup(extractedLead);
      const dupIdx = proseLeads.findIndex((pl) => normalizeLeadForDedup(pl) === normExt);
      if (dupIdx >= 0) {
        proseLeads[dupIdx] = pickRichestStemCandidate([proseLeads[dupIdx], extractedLead]);
      } else {
        proseLeads.push(extractedLead);
      }
    }
    return {
      subTopicRibbon: npVisibility.SUB_TOPIC && subTopics.length > 0 ? subTopics.join(" · ") : null,
      inquiryLead: npVisibility.LEARNING_GOAL && proseLeads.length > 0 ? proseLeads.join(" ") : null,
      cleanCommonStem: restStem,
    };
  };

  for (const item of stream) {
    if (item.type === "NP_RAW" && String(item.np.block_type || "").toUpperCase() === "LEARNING_GOAL") {
      const relQ = String(item.np.related_question_number || "").trim();
      if (relQ) {
        // 연결 대상 문항(예: 1번)이 제외(커트)되어 현재 페이지 활성 문항에 없으면 확인1 등 다른 문항으로 절대 넘어가 붙지 않도록 차단
        if (item.np.content && activeQnumsOnPage.has(relQ)) {
          const prev = goalsByRelQ.get(relQ);
          goalsByRelQ.set(relQ, prev ? `${prev} · ${item.np.content}` : item.np.content);
          pendingGoal = item.np.content;
          pendingGoalNp = item.np;
        }
        continue;
      }
      pendingGoal = pendingGoal ? `${pendingGoal} · ${item.np.content}` : item.np.content;
      pendingGoalNp = item.np;
      continue;
    }

    if (item.type === "NP_RAW") {
      // 대표 탐구 학습목표('[1] 분수의 의미를 알아봅시다...') 바로 아래에 핵심 개념 정리(CONCEPT_NOTE)가 먼저 오고
      // 그 아래에서 (1), (2)가 시작하는 경우, 첫 구간(핵심 개념 정리 화면) 최상단에도 원본 첫 줄(번호 배지 + 파란 학습목표)을 표시합니다.
      const relGoalQ = String(pendingGoalNp?.related_question_number || "").trim();
      const relNpQ = String(item.np.related_question_number || "").trim();
      const attachIntroGoalToConcept =
        Boolean(pendingGoal) &&
        npVisibility.LEARNING_GOAL &&
        String(item.np.block_type || "").toUpperCase() === "CONCEPT_NOTE" &&
        (!relGoalQ || !relNpQ || relGoalQ === relNpQ);

      const npGoalRibbon = attachIntroGoalToConcept ? pendingGoal : null;
      const npGoalBadgeQnum = attachIntroGoalToConcept ? relGoalQ || relNpQ || null : null;
      if (attachIntroGoalToConcept) {
        pendingGoal = null;
        pendingGoalNp = null;
      }

      const npUnit: Extract<LogicalUnit, { kind: "NON_PROB_BLOCK" }> = {
        kind: "NON_PROB_BLOCK",
        id: `np-${item.np.non_problem_id}`,
        np: item.np,
        sortOrder: item.sortOrder,
        goalRibbon: npGoalRibbon,
        goalBadgeQnum: npGoalBadgeQnum,
        weight: 1.8,
      };
      units.push(npUnit);
      const npKey = `np:${item.np.non_problem_id}`;
      if (!atomicByKey.has(npKey)) {
        atomicByKey.set(npKey, { kind: "NP", key: npKey, unit: npUnit });
        orderedAtomicKeys.push(npKey);
      }
      continue;
    }

    const curProbGroupIdx = probGroupCounter++;
    const allMems = item.members;
    const {
      extractedSubTopic,
      commonStem: rawCommonStem,
      subPrompts,
      commonQuestion2,
      subQuestion2s,
      sharedImages,
      ownImagesList,
    } = splitCommonStemAndSubPrompts(allMems);
    const pendingRelQ = String(pendingGoalNp?.related_question_number || "").trim();
    const matchingPendingGoal = !pendingRelQ || pendingRelQ === item.qnum ? pendingGoal : null;
    const groupPendingGoal = goalsByRelQ.get(item.qnum) || matchingPendingGoal || null;
    if (!pendingRelQ || pendingRelQ === item.qnum) {
      pendingGoal = null;
      pendingGoalNp = null;
    }

    const { subTopicRibbon, inquiryLead, cleanCommonStem } = partitionHeaderAndLead(
      [groupPendingGoal, allMems[0]?.learning_goal, extractedSubTopic],
      rawCommonStem
    );

    const groupHasSubCards = allMems.length >= 2 || Boolean(subPrompts[0]);
    const groupCorner = allMems[0]?.corner_name || allMems[0]?.sub_unit || "";
    const hideBadge = allMems.some((m) => /\[번호숨김\]/.test(m.question || ""));
    const hasExplicitCheckbox = allMems.some((m) => /\[체크박스\]/.test(m.question || ""));
    const hasExplicitNumber = allMems.some((m) => /\[번호표시\]/.test(m.question || ""));
    const checkboxBadge =
      !hideBadge &&
      (hasExplicitCheckbox || (!hasExplicitNumber && isAutoConceptCheckBadgeTarget(groupCorner, item.qnum)));
    allMems.forEach((prob, mIdx) => {
      const pKey = `prob:${prob.question_id}`;
      if (!atomicByKey.has(pKey)) {
        atomicByKey.set(pKey, {
          kind: "PROB_MEMBER",
          key: pKey,
          probGroupIdx: curProbGroupIdx,
          qnum: item.qnum,
          hideBadge,
          checkboxBadge,
          corner: groupCorner,
          sortOrder: item.sortOrder + mIdx,
          subTopicRibbon,
          inquiryLead,
          cleanCommonStem,
          commonQuestion2: groupHasSubCards ? commonQuestion2 : "",
          sharedImages: groupHasSubCards ? sharedImages : [],
          prob,
          subPrompt: groupHasSubCards ? subPrompts[mIdx] || "" : "",
          subQuestion2: groupHasSubCards ? subQuestion2s[mIdx] ?? (prob.question_2 || "") : prob.question_2 || "",
          ownImages: ownImagesList[mIdx] || [],
        });
        orderedAtomicKeys.push(pKey);
      }
    });

    // 소문항마다 그림+문장이 함께 있으면 스크롤이 생기지 않도록 1~2개씩 분리하되,
    // (1)과 (2) ①②③ 처럼 서로 다른 sub_num 아래에 소소문항(①②③) 묶음이 있을 때는 sub_num 경계를 먼저 지켜 ①②③이 반으로 쪼개지지 않게 함
    const subImgCount = ownImagesList.filter((arr) => arr.length > 0).length;
    const hasLongSubPrompts = subPrompts.some((sp) => sp.replace(/^\(\s*\d+\s*\)\s*/, "").trim().length >= 22);
    const maxSubsPerSlide =
      allMems.length >= 2 && subImgCount >= 2 && (hasLongSubPrompts || sharedImages.length > 0)
        ? 1
        : allMems.length >= 2 && subImgCount >= 2
          ? 2
          : allMems.length >= 4
            ? 2
            : 3;

    const subNumRuns: Array<{ start: number; end: number }> = [];
    {
      let rStart = 0;
      while (rStart < allMems.length) {
        const sVal = Number(allMems[rStart].sub_num) || 0;
        let rEnd = rStart + 1;
        while (rEnd < allMems.length && sVal > 0 && (Number(allMems[rEnd].sub_num) || 0) === sVal) {
          rEnd++;
        }
        subNumRuns.push({ start: rStart, end: rEnd });
        rStart = rEnd;
      }
    }
    const hasNestedSubSubRun = subNumRuns.length >= 2 && subNumRuns.some((r) => r.end - r.start >= 2);
    const sliceRanges: Array<{ start: number; end: number }> = [];
    if (hasNestedSubSubRun) {
      for (const r of subNumRuns) {
        const runLen = r.end - r.start;
        const runImgCnt = ownImagesList.slice(r.start, r.end).filter((arr) => arr.length > 0).length;
        const maxInRun = runImgCnt >= 2 ? maxSubsPerSlide : Math.max(3, maxSubsPerSlide);
        for (let pos = r.start; pos < r.end; pos += maxInRun) {
          sliceRanges.push({ start: pos, end: Math.min(r.end, pos + maxInRun) });
        }
        if (runLen === 0) break;
      }
    } else {
      for (let s = 0; s < allMems.length; s += maxSubsPerSlide) {
        sliceRanges.push({ start: s, end: Math.min(allMems.length, s + maxSubsPerSlide) });
      }
    }

    for (const { start: s, end: sEnd } of sliceRanges) {
      const sliceMems = allMems.slice(s, sEnd);
      const slicePrompts = subPrompts.slice(s, sEnd);
      const sliceImgs = ownImagesList.slice(s, sEnd);
      const hasAnyImg = sharedImages.length > 0 || sliceImgs.some((arr) => arr.length > 0);
      const weight = sliceMems.length >= 2 ? 1.85 : hasAnyImg ? 1.55 : 0.85;
      const hasSliceSubCards = allMems.length >= 2 || Boolean(slicePrompts[0]);
      const refinedSlice = refineSlideUnitSubPrompts(
        sliceMems.map((prob, mIdx) => ({
          prob: { ...prob, question_2: subQuestion2s[s + mIdx] ?? prob.question_2 },
          baseSubPrompt: hasSliceSubCards ? slicePrompts[mIdx] || "" : "",
          ownImages: sliceImgs[mIdx] || [],
        })),
        hasSliceSubCards
      );

      units.push({
        kind: "PROB_GROUP",
        id: `pg-${pageNumber}-${item.qnum}-${s}-${sliceMems[0]?.question_id}`,
        qnum: item.qnum,
        hideBadge,
        checkboxBadge,
        corner: sliceMems[0]?.corner_name || sliceMems[0]?.sub_unit || "",
        sortOrder: item.sortOrder + s,
        subTopicRibbon,
        inquiryLead,
        commonStem: cleanCommonStem,
        commonQuestion2: refinedSlice.commonQuestion2,
        sharedImages: hasSliceSubCards ? sharedImages : [],
        members: refinedSlice.members,
        hasAnyImage: hasAnyImg,
        weight,
      });
    }
  }

  if (pendingGoal && pendingGoalNp && npVisibility.LEARNING_GOAL) {
    const goalOnlyUnit: Extract<LogicalUnit, { kind: "NON_PROB_BLOCK" }> = {
      kind: "NON_PROB_BLOCK",
      id: `np-${pendingGoalNp.non_problem_id}`,
      np: { ...pendingGoalNp, content: pendingGoal },
      sortOrder: pendingGoalNp.sort_order || 1,
      goalRibbon: null,
      goalBadgeQnum: String(pendingGoalNp.related_question_number || "").trim() || null,
      weight: 1.0,
    };
    if (probGroups.length === 0) {
      units.unshift(goalOnlyUnit);
    } else {
      units.push(goalOnlyUnit);
    }
    const gKey = `np:${pendingGoalNp.non_problem_id}`;
    if (!atomicByKey.has(gKey)) {
      atomicByKey.set(gKey, { kind: "NP", key: gKey, unit: goalOnlyUnit });
      if (probGroups.length === 0) orderedAtomicKeys.unshift(gKey);
      else orderedAtomicKeys.push(gKey);
    }
  }

  if (units.length === 0) return [];

  // 수동으로 저장된 구간 구성(customSlidePlan)이 있으면 현재 표시 중인 항목들과 정합성을 맞춰 우선 배치
  if (Array.isArray(customSlidePlan) && customSlidePlan.length > 0 && orderedAtomicKeys.length > 0) {
    const stagingKeyAlias = new Map<string, string>();
    for (const pr of pageProblems) {
      if (pr.staging_id && pr.question_id) {
        stagingKeyAlias.set(`prob:staging-${pr.staging_id}`, `prob:${pr.question_id}`);
      }
    }
    const activeSet = new Set(orderedAtomicKeys);
    const seen = new Set<string>();
    const reconciledGroups: string[][] = [];

    for (const rawGrp of customSlidePlan) {
      if (!Array.isArray(rawGrp)) continue;
      const kept = rawGrp
        .map((k) => {
          const s = String(k || "").trim();
          return stagingKeyAlias.get(s) || s;
        })
        .filter((k) => activeSet.has(k) && !seen.has(k));
      if (kept.length > 0) {
        kept.forEach((k) => seen.add(k));
        reconciledGroups.push(kept);
      }
    }

    // 비문항 토글 ON 또는 서브문항 분리·추가 등으로 새로 노출된 항목은 읽기 순서를 깨지 않도록 배치:
    // - 앞뒤 항목이 같은 구간에 묶여 있거나, 같은 대문항 소문항들이 이미 한 구간에 병합되어 있으면 해당 구간 내부 직전 항목 바로 뒤에 삽입
    // - 그 외에는 직전 항목이 속한 구간 바로 다음 구간으로 삽입
    orderedAtomicKeys.forEach((key, ordIdx) => {
      if (seen.has(key)) return;
      let prevSeenKey: string | null = null;
      for (let p = ordIdx - 1; p >= 0; p--) {
        if (seen.has(orderedAtomicKeys[p])) {
          prevSeenKey = orderedAtomicKeys[p];
          break;
        }
      }
      let nextSeenKey: string | null = null;
      for (let n = ordIdx + 1; n < orderedAtomicKeys.length; n++) {
        if (seen.has(orderedAtomicKeys[n])) {
          nextSeenKey = orderedAtomicKeys[n];
          break;
        }
      }
      if (!prevSeenKey) {
        reconciledGroups.unshift([key]);
      } else {
        const gIdx = reconciledGroups.findIndex((g) => g.includes(prevSeenKey!));
        if (gIdx >= 0) {
          const grp = reconciledGroups[gIdx];
          const curAtom = atomicByKey.get(key);
          const prevAtom = atomicByKey.get(prevSeenKey);
          const sameMergedProbGroup =
            curAtom?.kind === "PROB_MEMBER" &&
            prevAtom?.kind === "PROB_MEMBER" &&
            curAtom.probGroupIdx === prevAtom.probGroupIdx &&
            grp.filter((k) => {
              const a = atomicByKey.get(k);
              return a?.kind === "PROB_MEMBER" && a.probGroupIdx === curAtom.probGroupIdx;
            }).length >= 2;
          if ((nextSeenKey && grp.includes(nextSeenKey)) || sameMergedProbGroup) {
            const pos = grp.indexOf(prevSeenKey);
            grp.splice(pos + 1, 0, key);
          } else {
            reconciledGroups.splice(gIdx + 1, 0, [key]);
          }
        } else {
          reconciledGroups.push([key]);
        }
      }
      seen.add(key);
    });

    if (reconciledGroups.length > 0) {
      return reconciledGroups.map((slideKeys, sIdx) => {
        const slideUnits: LogicalUnit[] = [];
        for (let kIdx = 0; kIdx < slideKeys.length; kIdx++) {
          const atom = atomicByKey.get(slideKeys[kIdx]);
          if (!atom) continue;
          if (atom.kind === "NP") {
            slideUnits.push(atom.unit);
            continue;
          }
          // 같은 대문항의 소문항들이 한 구간 안에 연속 배치되면 공통 발문이 중복되지 않도록 하나의 PROB_GROUP 카드로 합침
          const run: Array<Extract<AtomicSlideItem, { kind: "PROB_MEMBER" }>> = [atom];
          while (kIdx + 1 < slideKeys.length) {
            const nextAtom = atomicByKey.get(slideKeys[kIdx + 1]);
            if (nextAtom && nextAtom.kind === "PROB_MEMBER" && nextAtom.probGroupIdx === atom.probGroupIdx) {
              run.push(nextAtom);
              kIdx++;
            } else {
              break;
            }
          }
          const hasAnyImg = atom.sharedImages.length > 0 || run.some((r) => r.ownImages.length > 0);
          const weight = run.length >= 2 ? 1.85 : hasAnyImg ? 1.55 : 0.85;
          const hasRunSubCards = run.length >= 2 || Boolean(run[0]?.subPrompt);
          const refinedRun = refineSlideUnitSubPrompts(
            run.map((r) => ({
              prob: { ...r.prob, question_2: r.subQuestion2 },
              baseSubPrompt: r.subPrompt,
              ownImages: r.ownImages,
            })),
            hasRunSubCards
          );
          slideUnits.push({
            kind: "PROB_GROUP",
            id: `pg-custom-${pageNumber}-${sIdx}-${atom.qnum}-${run[0].prob.question_id}`,
            qnum: atom.qnum,
            hideBadge: atom.hideBadge,
            checkboxBadge: atom.checkboxBadge,
            corner: atom.corner,
            sortOrder: run[0].sortOrder,
            subTopicRibbon: atom.subTopicRibbon,
            inquiryLead: atom.inquiryLead,
            commonStem: atom.cleanCommonStem,
            commonQuestion2: refinedRun.commonQuestion2,
            sharedImages: atom.sharedImages,
            members: refinedRun.members,
            hasAnyImage: hasAnyImg,
            weight,
          });
        }
        return {
          slideIndex: sIdx + 1,
          totalInPage: reconciledGroups.length,
          bandLabel: bandName(sIdx, reconciledGroups.length),
          pageNumber,
          units: slideUnits,
          itemKeys: slideKeys,
        };
      });
    }
  }

  let grouped: Array<{ units: LogicalUnit[] }> = [];

  if (splitMode === "focus_1" || units.length === 1) {
    grouped = units.map((u) => ({ units: [u] }));
  } else if (splitMode === "band_2" || splitMode === "band_3") {
    // 강제 상·하 2분할 / 상·중·하 3분할에서도 좌·우 세로 2분할 없이 100% 풀폭 상하 적층만 수행하며,
    // 비문항(도전 힌트/개념 노트)끼리는 한 화면 아래에 숨어 스크롤되지 않도록 분리 우선!
    const targetSlides = Math.min(units.length, splitMode === "band_2" ? 2 : 3);
    const totalW = units.reduce((acc, u) => acc + u.weight, 0);
    const idealW = totalW / targetSlides;
    let cur: LogicalUnit[] = [];
    let curW = 0;
    units.forEach((u, idx) => {
      const remUnits = units.length - idx;
      const remSlides = targetSlides - grouped.length;
      const bothNonProb = cur.length > 0 && (cur[cur.length - 1].kind === "NON_PROB_BLOCK" || u.kind === "NON_PROB_BLOCK");
      if (
        cur.length > 0 &&
        remSlides > 1 &&
        (bothNonProb || cur.length >= 2 || curW + u.weight * 0.55 > idealW || remUnits < remSlides)
      ) {
        grouped.push({ units: cur });
        cur = [u];
        curW = u.weight;
      } else {
        cur.push(u);
        curW += u.weight;
      }
    });
    if (cur.length > 0) {
      grouped.push({ units: cur });
    }
  } else {
    // auto_band (기본 추천):
    // - 세로 2분할(좌·우 쪼개기) 0%! 모든 슬라이드는 100% 가로 풀폭 사용
    // - 비문항(개념 노트·도전 1·도전 2 힌트), 그림이 있는 문항, 다중 소문항은 각각 독립 가로 화면 1장에 단독 배치하여 스크롤 없이 한눈에 표시
    // - 그림이 전혀 없는 짧은 텍스트 단문항 2개가 연속될 때만 상·하 풀폭으로 2개까지 묶음
    let i = 0;
    while (i < units.length) {
      const u = units[i];
      const next = units[i + 1];
      const canPairTextOnly =
        u.kind === "PROB_GROUP" &&
        next?.kind === "PROB_GROUP" &&
        u.members.length === 1 &&
        next.members.length === 1 &&
        !u.hasAnyImage &&
        !next.hasAnyImage &&
        u.commonStem.length <= 135 &&
        next.commonStem.length <= 135;

      if (canPairTextOnly) {
        grouped.push({ units: [u, next] });
        i += 2;
      } else {
        grouped.push({ units: [u] });
        i += 1;
      }
    }
  }

  return grouped.map((g, idx) => ({
    slideIndex: idx + 1,
    totalInPage: grouped.length,
    bandLabel: bandName(idx, grouped.length),
    pageNumber,
    units: g.units,
    itemKeys: g.units.flatMap(unitToItemKeys),
  }));
}

