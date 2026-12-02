// src/lib/hq/messengerHubTypes.ts
// 본부 사내 메신저 — 팀 허브(Team Hub), 공지 히스토리, 중요 설정, 대화방 고정/정렬 공용 타입

export interface HqChatNoticeHistoryItem {
  id: string;
  text: string;
  author_id: string;
  author_name: string;
  created_at: string;
  source_message_id?: string;
}

export interface HqChatImportantItem {
  message_id: string;
  content: string;
  sender_id: string;
  sender_name: string;
  message_created_at: string;
  flagged_by_id: string;
  flagged_by_name: string;
  flagged_at: string;
}

export interface HqChatUserRoomPrefs {
  pinnedRoomIds: string[];
  teamHubOrder: string[];
  pinnedOrder: string[];
  normalOrder: string[];
}

export const EMPTY_USER_ROOM_PREFS: HqChatUserRoomPrefs = {
  pinnedRoomIds: [],
  teamHubOrder: [],
  pinnedOrder: [],
  normalOrder: [],
};

export interface HqMessengerMetaPayload {
  pinsByRoom: Record<string, string>;
  teamHubIds: string[];
  noticeHistoryByRoom: Record<string, HqChatNoticeHistoryItem[]>;
  importantByRoom: Record<string, HqChatImportantItem[]>;
  userPrefs: HqChatUserRoomPrefs;
  canPromoteTeamHub: boolean;
}

/** 메시지 텍스트에서 @멘션 토큰 추출 (예: "@김문수", "@전체", "@팀허브전체") */
export function extractMentionTokens(text: string): string[] {
  if (!text) return [];
  const matches = text.match(/@([가-힣a-zA-Z0-9_]+)/g);
  if (!matches) return [];
  return Array.from(new Set(matches.map((m) => m.slice(1))));
}

/** 메시지가 특정 사용자(이름) 또는 전체 멘션을 포함하는지 판별 */
export function isMentioningMe(text: string, myName: string): boolean {
  const tokens = extractMentionTokens(text);
  if (tokens.length === 0) return false;
  const cleanMe = String(myName || "").trim();
  return tokens.some(
    (t) =>
      t === "전체" ||
      t === "팀허브전체" ||
      t === "모임멤버전체" ||
      t === "방멤버전체" ||
      (cleanMe && t === cleanMe)
  );
}
