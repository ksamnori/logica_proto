// src/lib/hq/meetingSpeakerMapper.ts
import type { HqMeetingAttendee, HqMember } from "./types";

export interface SpeakerTurnLike {
  speaker: string;
  text: string;
  start?: number;
  end?: number;
}

export interface SpeakerProfile {
  rawSpeaker: string;
  turnCount: number;
  sampleTexts: string[];
}

export interface AiMinutesSummaryLike {
  summary: string;
  decisions?: string[];
  tasks?: Array<{
    assignee: string;
    role?: string;
    task_type: string;
    description: string;
    deadline?: string | null;
  }>;
}

const DIALOGUE_HEADER_RE =
  /^(?:■|##|🗣️)\s*(?:화자\s*분리\s*대화(?:록|\s*기록)?|원본\s*대화\s*기록|상세\s*대화\s*기록|대화록)(?:\s*\([^)]*\))?\s*:?\s*$/;
const SECTION_BOUNDARY_RE = /^(?:■\s+|##\s+|─{4,}|\[🎙️)/;
const DIALOGUE_LINE_RE = /^([^:\n]{1,32}):\s+(.+)$/;
const FALLBACK_RAW_SPEAKER_LINE_RE =
  /^((?:화자|참석자|Speaker)\s*[A-Za-z0-9가-힣]+|[A-Z]|[0-9]{1,2}):\s+(.+)$/i;

function isLikelyDialogueSpeakerToken(raw: string): boolean {
  const s = raw.trim();
  if (!s || s.length > 28) return false;
  if (/^https?$/i.test(s)) return false;
  if (/^\d{1,2}$/.test(s)) return true;
  if (/^\d{1,2}:\d{2}/.test(s)) return false;
  if (/^[-•*]/.test(s)) return false;
  return true;
}

function truncateSample(text: string, maxLen = 68): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 실시간 STT 세그먼트 배열에서 화자별 발언 횟수와 대표 발언 예시(최대 2문장)를 추출합니다.
 */
export function extractSpeakerProfilesFromTurns(
  turns: SpeakerTurnLike[]
): SpeakerProfile[] {
  const map = new Map<string, SpeakerProfile>();

  for (const turn of turns) {
    const raw = String(turn.speaker || "화자").trim() || "화자";
    const text = String(turn.text || "").trim();
    let entry = map.get(raw);
    if (!entry) {
      entry = {
        rawSpeaker: raw,
        turnCount: 0,
        sampleTexts: [],
      };
      map.set(raw, entry);
    }
    entry.turnCount += 1;
    if (text && entry.sampleTexts.length < 2) {
      const sample = truncateSample(text);
      if (!entry.sampleTexts.includes(sample)) {
        entry.sampleTexts.push(sample);
      }
    }
  }

  return Array.from(map.values());
}

/**
 * 화자 매핑(rawSpeaker -> 배정 이름)을 모든 대화 구간에 동시 적용합니다.
 * (동시 매핑이므로 화자 A <-> 화자 B 맞교환 시에도 덮어쓰기 충돌이 발생하지 않음)
 */
export function applySpeakerMapToTurns<T extends SpeakerTurnLike>(
  turns: T[],
  speakerMap: Record<string, string>
): T[] {
  return turns.map((turn) => {
    const key = String(turn.speaker || "").trim();
    const mapped = String(speakerMap[key] || "").trim();
    if (!mapped || mapped === key) return turn;
    return {
      ...turn,
      speaker: mapped,
    };
  });
}

function replaceExplicitSpeakerPlaceholdersInProse(
  text: string,
  speakerMap: Record<string, string>
): string {
  let next = text;
  const entries = Object.entries(speakerMap)
    .map(([k, v]) => [k.trim(), v.trim()] as const)
    .filter(([k, v]) => Boolean(k) && Boolean(v) && k !== v);

  if (entries.length === 0) return next;

  // 단일 패스 토큰 치환을 위해 패턴-이름 매핑 구성 ("1" 단독 숫자는 일반 문장 내 오치환 방지를 위해 "화자 1" 형태만 치환)
  const tokenToName = new Map<string, string>();
  for (const [raw, target] of entries) {
    if (/^(?:화자|참석자|Speaker)\s*/i.test(raw)) {
      tokenToName.set(raw, target);
    } else if (/^[0-9A-Za-z]{1,3}$/.test(raw)) {
      tokenToName.set(`화자 ${raw}`, target);
      tokenToName.set(`화자${raw}`, target);
      tokenToName.set(`참석자 ${raw}`, target);
      tokenToName.set(`Speaker ${raw}`, target);
    } else {
      tokenToName.set(raw, target);
    }
  }

  if (tokenToName.size === 0) return next;
  const sortedTokens = Array.from(tokenToName.keys()).sort(
    (a, b) => b.length - a.length
  );
  const pattern = new RegExp(
    sortedTokens.map((t) => escapeRegExp(t)).join("|"),
    "g"
  );
  next = next.replace(pattern, (matched) => tokenToName.get(matched) || matched);
  return next;
}

function resolveMappedAssigneeLabel(
  rawAssignee: string,
  speakerMap: Record<string, string>
): string {
  const clean = rawAssignee.trim();
  if (!clean) return rawAssignee;

  for (const [raw, target] of Object.entries(speakerMap)) {
    const k = raw.trim();
    const v = target.trim();
    if (!k || !v || k === v) continue;
    if (
      clean === k ||
      clean === `화자 ${k}` ||
      clean === `화자${k}` ||
      clean === `참석자 ${k}` ||
      clean.toLowerCase() === `speaker ${k.toLowerCase()}`
    ) {
      return v;
    }
  }
  return rawAssignee;
}

export function applySpeakerMapToAiResult<T extends AiMinutesSummaryLike>(
  aiResult: T | null,
  speakerMap: Record<string, string>
): T | null {
  if (!aiResult) return null;
  return {
    ...aiResult,
    summary: replaceExplicitSpeakerPlaceholdersInProse(
      aiResult.summary || "",
      speakerMap
    ),
    decisions: Array.isArray(aiResult.decisions)
      ? aiResult.decisions.map((d) =>
          replaceExplicitSpeakerPlaceholdersInProse(d, speakerMap)
        )
      : aiResult.decisions,
    tasks: Array.isArray(aiResult.tasks)
      ? aiResult.tasks.map((t) => ({
          ...t,
          assignee: resolveMappedAssigneeLabel(t.assignee || "", speakerMap),
          description: replaceExplicitSpeakerPlaceholdersInProse(
            t.description || "",
            speakerMap
          ),
        }))
      : aiResult.tasks,
  };
}

/**
 * 이미 저장된 회의록 텍스트(summary_notes) 내부의 [■ 화자 분리 대화록] 구간에서
 * 화자별 대화 내역을 파싱합니다.
 */
export function parseDialogueTurnsFromSummaryNotes(
  summaryNotes?: string | null
): SpeakerTurnLike[] {
  const raw = String(summaryNotes || "");
  if (!raw.trim()) return [];

  const lines = raw.split(/\r?\n/);
  const hasExplicitHeader = lines.some((l) => DIALOGUE_HEADER_RE.test(l.trim()));

  const turns: SpeakerTurnLike[] = [];
  let inDialogue = false;

  if (hasExplicitHeader) {
    for (const line of lines) {
      const trimmed = line.trim();
      if (DIALOGUE_HEADER_RE.test(trimmed)) {
        inDialogue = true;
        continue;
      }
      if (inDialogue && SECTION_BOUNDARY_RE.test(trimmed)) {
        inDialogue = false;
        continue;
      }
      if (!inDialogue || !trimmed) continue;

      const m = trimmed.match(DIALOGUE_LINE_RE);
      if (m && isLikelyDialogueSpeakerToken(m[1])) {
        turns.push({
          speaker: m[1].trim(),
          text: m[2].trim(),
        });
      } else if (turns.length > 0) {
        turns[turns.length - 1].text += ` ${trimmed}`;
      }
    }
    return turns;
  }

  // 명시적 헤더 없이 "화자 1: ..." 또는 "1: ..." 형태로만 저장된 텍스트 폴백 감지
  const fallbackTurns: SpeakerTurnLike[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const m = trimmed.match(FALLBACK_RAW_SPEAKER_LINE_RE);
    if (m && isLikelyDialogueSpeakerToken(m[1])) {
      fallbackTurns.push({
        speaker: m[1].trim(),
        text: m[2].trim(),
      });
    }
  }
  return fallbackTurns.length >= 2 ? fallbackTurns : [];
}

export type SummaryNotesSegment =
  | {
      kind: "text";
      content: string;
    }
  | {
      kind: "dialogue";
      headerTitle: string;
      rawText: string;
      turns: SpeakerTurnLike[];
    };

function parseTurnsFromDialogueLines(dialogueLines: string[]): SpeakerTurnLike[] {
  const turns: SpeakerTurnLike[] = [];
  for (const rawLine of dialogueLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const m = trimmed.match(DIALOGUE_LINE_RE);
    if (m && isLikelyDialogueSpeakerToken(m[1])) {
      turns.push({
        speaker: m[1].trim(),
        text: m[2].trim(),
      });
    } else if (turns.length > 0) {
      turns[turns.length - 1].text += `\n${trimmed}`;
    }
  }
  return turns;
}

/**
 * 저장된 회의록 텍스트(summary_notes)를 일반 요약 텍스트 구간과 [화자 분리 대화록] 구간으로 분리합니다.
 * - 상세 열람 시 요약·결정사항·액션아이템은 즉시 보여주고, 길이가 긴 화자 분리 대화록은 기본 접힘(아코디언)으로 렌더링할 때 사용합니다.
 */
export function splitSummaryNotesIntoSegments(
  summaryNotes?: string | null
): SummaryNotesSegment[] {
  const raw = String(summaryNotes || "");
  if (!raw.trim()) return [];

  const lines = raw.split(/\r?\n/);
  const hasExplicitHeader = lines.some((l) => DIALOGUE_HEADER_RE.test(l.trim()));

  if (!hasExplicitHeader) {
    return [{ kind: "text", content: raw.trim() }];
  }

  const segments: SummaryNotesSegment[] = [];
  let textBuffer: string[] = [];
  let dialogueBuffer: string[] = [];
  let currentHeaderTitle = "화자 분리 대화록";
  let inDialogue = false;

  const flushText = () => {
    const joined = textBuffer.join("\n").trim();
    if (joined) {
      segments.push({ kind: "text", content: joined });
    }
    textBuffer = [];
  };

  const flushDialogue = () => {
    const rawDialogue = dialogueBuffer.join("\n").trim();
    if (rawDialogue) {
      segments.push({
        kind: "dialogue",
        headerTitle: currentHeaderTitle,
        rawText: rawDialogue,
        turns: parseTurnsFromDialogueLines(dialogueBuffer),
      });
    }
    dialogueBuffer = [];
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (DIALOGUE_HEADER_RE.test(trimmed)) {
      if (inDialogue) {
        flushDialogue();
      } else {
        flushText();
      }
      inDialogue = true;
      currentHeaderTitle =
        trimmed.replace(/^(?:■|##|🗣️)\s*/, "").replace(/:$/, "").trim() ||
        "화자 분리 대화록";
      continue;
    }

    if (inDialogue && SECTION_BOUNDARY_RE.test(trimmed)) {
      flushDialogue();
      inDialogue = false;
      textBuffer.push(line);
      continue;
    }

    if (inDialogue) {
      dialogueBuffer.push(line);
    } else {
      textBuffer.push(line);
    }
  }

  if (inDialogue) {
    flushDialogue();
  } else {
    flushText();
  }

  return segments;
}

export function extractSpeakerProfilesFromSummaryNotes(
  summaryNotes?: string | null
): SpeakerProfile[] {
  return extractSpeakerProfilesFromTurns(
    parseDialogueTurnsFromSummaryNotes(summaryNotes)
  );
}

/**
 * 저장된 summary_notes 텍스트 내의 화자 라벨과 액션 아이템 담당자([화자])를 일괄 치환합니다.
 */
export function applySpeakerMapToSummaryNotes(
  summaryNotes: string,
  speakerMap: Record<string, string>
): string {
  const raw = String(summaryNotes || "");
  if (!raw.trim()) return raw;

  const normalizedMap: Record<string, string> = {};
  let hasActiveMapping = false;
  for (const [k, v] of Object.entries(speakerMap)) {
    const ck = k.trim();
    const cv = v.trim();
    if (ck && cv && ck !== cv) {
      normalizedMap[ck] = cv;
      hasActiveMapping = true;
    }
  }
  if (!hasActiveMapping) return raw;

  const lines = raw.split(/\r?\n/);
  const hasExplicitHeader = lines.some((l) => DIALOGUE_HEADER_RE.test(l.trim()));
  let inDialogue = false;
  let inActionItems = false;

  const outLines = lines.map((line) => {
    const trimmed = line.trim();

    if (DIALOGUE_HEADER_RE.test(trimmed)) {
      inDialogue = true;
      inActionItems = false;
      return line;
    }
    if (/^■\s*후속\s*액션\s*아이템/.test(trimmed)) {
      inDialogue = false;
      inActionItems = true;
      return line;
    }
    if (SECTION_BOUNDARY_RE.test(trimmed)) {
      inDialogue = false;
      inActionItems = false;
      return line;
    }

    if (inDialogue || !hasExplicitHeader) {
      const targetRe = hasExplicitHeader
        ? DIALOGUE_LINE_RE
        : FALLBACK_RAW_SPEAKER_LINE_RE;
      const m = trimmed.match(targetRe);
      if (m && isLikelyDialogueSpeakerToken(m[1])) {
        const curSpeaker = m[1].trim();
        const mapped = normalizedMap[curSpeaker];
        if (mapped) {
          const leadingSpace = line.match(/^\s*/)?.[0] || "";
          return `${leadingSpace}${mapped}: ${m[2]}`;
        }
      }
      if (inDialogue) return line;
    }

    if (inActionItems) {
      const taskMatch = line.match(/^(\s*-\s*\[)([^\]]+)(\]\s*.*)$/);
      if (taskMatch) {
        const nextAssignee = resolveMappedAssigneeLabel(
          taskMatch[2],
          normalizedMap
        );
        const nextRest = replaceExplicitSpeakerPlaceholdersInProse(
          taskMatch[3],
          normalizedMap
        );
        return `${taskMatch[1]}${nextAssignee}${nextRest}`;
      }
    }

    return replaceExplicitSpeakerPlaceholdersInProse(line, normalizedMap);
  });

  return outLines.join("\n");
}

/**
 * 저장된 summary_notes의 마지막(최신) AI 녹음 블록에 새로 분석된 AI 요약(실명 반영)을 교체 삽입합니다.
 */
export function replaceLatestAiSummaryInNotes(
  summaryNotes: string,
  newAi: AiMinutesSummaryLike
): string {
  const divider = "\n\n────────────────────\n\n";
  const blocks = summaryNotes.split(/\n+─{6,}\n+/);
  const lastIdx = blocks.length - 1;
  const targetBlock = blocks[lastIdx] || "";

  const lines = targetBlock.split(/\r?\n/);
  const headerLine =
    lines[0]?.trim().startsWith("[🎙️")
      ? lines[0].trim()
      : `[🎙️ AI 음성 회의록 요약 · 화자 실명 반영]`;

  const dialogueHeaderIdx = lines.findIndex((l) =>
    DIALOGUE_HEADER_RE.test(l.trim())
  );
  const dialogueTail =
    dialogueHeaderIdx >= 0 ? lines.slice(dialogueHeaderIdx).join("\n") : "";

  const rebuilt = [
    headerLine,
    "■ 핵심 요약",
    newAi.summary.trim(),
    newAi.decisions && newAi.decisions.length > 0
      ? `\n■ 결정·합의 사항\n${newAi.decisions.map((d) => `- ${d}`).join("\n")}`
      : "",
    newAi.tasks && newAi.tasks.length > 0
      ? `\n■ 후속 액션 아이템\n${newAi.tasks
          .map(
            (t) =>
              `- [${t.assignee}] ${t.description}${
                t.deadline ? ` (기한: ${t.deadline})` : ""
              }`
          )
          .join("\n")}`
      : "",
    dialogueTail ? `\n${dialogueTail}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  blocks[lastIdx] = rebuilt;
  return blocks.join(divider);
}

/**
 * 화자 배정 결과에서 본부 재직 구성원과 일치하는 인원을 추출하여 미팅 참석자(HqMeetingAttendee) 배열로 반환합니다.
 * (새 녹음 회의 생성 또는 기존 미팅 화자 배정 시 해당 인원에게도 참석자 열람 권한을 자동 부여)
 */
export function resolveAssignedHqAttendeesFromSpeakerMap(
  speakerMap: Record<string, string>,
  members: HqMember[],
  existingAttendees: HqMeetingAttendee[] = []
): HqMeetingAttendee[] {
  const activeMembers = members.filter(
    (m) => m.work_status === "재직" && !m.is_ghost
  );
  const result: HqMeetingAttendee[] = [...existingAttendees];

  for (const assignedRaw of Object.values(speakerMap)) {
    const cleanName = String(assignedRaw || "").trim();
    if (!cleanName) continue;

    const alreadyIn = result.some((a) => a.name.trim() === cleanName);
    if (alreadyIn) continue;

    const matchedMember = activeMembers.find(
      (m) => m.name.trim() === cleanName
    );
    if (matchedMember) {
      result.push({
        member_id: matchedMember.instructor_id,
        name: matchedMember.name,
        department: matchedMember.department,
        rsvp: "ATTENDING",
        responded: true,
      });
    }
  }

  return result;
}
