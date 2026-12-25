// src/lib/manuscriptIngestShared.ts
// 집필 원고 업로드 → 검수 → 반영 공용 상수/검증 (서버·클라이언트 공용)

export const INGEST_FILE_KINDS = ["coords", "pdf", "idml"] as const;
export type IngestFileKind = (typeof INGEST_FILE_KINDS)[number];

/** 저장소 경로는 ASCII 고정 이름 (한글 파일명은 DB에만 기록) */
export const INGEST_STORAGE_NAME: Record<IngestFileKind, string> = {
  coords: "coords.json",
  pdf: "extract.pdf",
  idml: "source.idml",
};

export const INGEST_MAX_FILE_BYTES = 300 * 1024 * 1024;

export const MATCH_STATUSES = [
  "NEW",
  "SAME_AS_EXISTING",
  "IMAGE_UPGRADE",
  "REVISION_CANDIDATE",
  "CONFLICT",
] as const;
export type MatchStatus = (typeof MATCH_STATUSES)[number];

export const DECISIONS = ["PENDING", "LINK_EXISTING", "CREATE_NEW", "CREATE_REVISION", "SKIP"] as const;
export type Decision = (typeof DECISIONS)[number];

export const MATCH_STATUS_LABEL: Record<MatchStatus, string> = {
  NEW: "신규 문항",
  SAME_AS_EXISTING: "기존과 같은 문항",
  IMAGE_UPGRADE: "같은 글·그림 확인 필요(구 이미지)",
  REVISION_CANDIDATE: "개편 후보(내용 변경)",
  CONFLICT: "후보 여러 개",
};

export const DECISION_LABEL: Record<Decision, string> = {
  PENDING: "결정 필요",
  LINK_EXISTING: "기존 문항에 연결",
  CREATE_NEW: "새 문항으로 등록",
  CREATE_REVISION: "개편 문항으로 등록",
  SKIP: "반영 안 함",
};

/**
 * 표준 교재 키: 학교급|시리즈|학년-권|본책/워크북|단원
 * 예) E|MAX|3-1|본책|1
 */
export const CANONICAL_KEY_RE = /^[EMH]\|[A-Z0-9가-힣]{1,20}\|\d{1,2}-\d{1,2}\|(본책|워크북)\|\d{1,3}$/;

export function isValidCanonicalKey(key: unknown): key is string {
  return typeof key === "string" && CANONICAL_KEY_RE.test(key.normalize("NFC").trim());
}

export function describeCanonicalKey(key: string): string {
  const [school, series, gv, type, unit] = key.split("|");
  const schoolLbl = school === "M" ? "중등" : school === "H" ? "고등" : "초등";
  return `${schoolLbl}로지카 ${series} ${gv} ${type === "워크북" ? "워크북 " : ""}${unit}단원`;
}

/*
 * 교재끼리 문항을 합치지 않는 규칙 (구판·MAX·PRO 는 항상 각자 문항을 갖고 '같은 문제' 관계만 남긴다)
 *  - question_ingest_staging.matched_question_id : 반영할 초안 교재 '자신의' 문항만 (원고 재업로드 시 갱신 대상)
 *  - audit_flags.compare_question_id             : 다른 교재에서 찾은 비교 문항
 *  - audit_flags.link_same_question              : 새 문항으로 등록하면서 비교 문항과 '같은 문제'로 연결
 */
type Flags = Record<string, any> | null | undefined;

export function matchCandidates(flags: Flags): Array<Record<string, any>> {
  return [
    ...(Array.isArray(flags?.candidates) ? flags.candidates : []),
    ...(Array.isArray(flags?.similar_candidates) ? flags.similar_candidates : []),
  ].filter((c) => c?.question_id);
}

/** 비교 문항과 본문·정답이 다른지 (그림만 다르면 같은 문제로 본다) */
export function differsFromMatch(flags: Flags, questionId: string): boolean {
  const cand = matchCandidates(flags).find((c) => String(c.question_id) === questionId);
  const changes: unknown[] = Array.isArray(cand?.changes)
    ? cand.changes
    : flags?.content_changed === true
      ? Array.isArray(flags.changes) && flags.changes.length ? flags.changes : ["내용"]
      : [];
  return changes.some((c) => String(c) !== "그림");
}

export const SEPARATE_LINK_LABEL = "새 문항으로 등록 + 같은 문제로 연결";
export const OWN_LINK_LABEL = "이 초안의 기존 문항에 반영";
