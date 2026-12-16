// src/lib/alimtalkQueueMeta.ts
// 발송 대기열(alimtalk_queue) 출처(데스크/출결/강사) 구분 및 중복 방지 유틸리티
// - DB 스키마 변경(마이그레이션) 없이 즉시 동작하도록 비출결 행의 미사용 status_label 컬럼에 출처 메타데이터를 안전하게 인코딩합니다.

export const ATTENDANCE_TEMPLATE_ID = "KA01TP260921034958500GAtQOl600yJ";
export const LEGACY_ATTENDANCE_TEMPLATE_ID = "KA01TP260826014520504X1Fplf8R0FH";
const LEGACY_META_PREFIX = "__META__:";
const COMPACT_META_PREFIX = "__M:";

export function isAttendanceTemplateId(templateId?: string | null): boolean {
  const tpl = String(templateId || "").trim();
  return tpl === ATTENDANCE_TEMPLATE_ID || tpl === LEGACY_ATTENDANCE_TEMPLATE_ID;
}

export function isAttendanceQueueRow(row: any): boolean {
  if (!row) return false;
  if (isAttendanceTemplateId(row.template_id)) return true;
  const title = String(row.preview_title || "").trim();
  return title.startsWith("[출결]");
}

const WEEK_KO = ["일", "월", "화", "수", "목", "금", "토"];

/**
 * 발송 대기열 행의 날짜+시각 문자열을 통일 포맷(`MM/DD(요일) HH:mm ...`)으로 반환합니다.
 * - `time_string`에 날짜가 없고 시각(`15:19 (클리닉실 입실)`)만 있는 기존 행도 `created_at`에서 KST 날짜를 보강합니다.
 * - `time_string`이 비어 있는 일반 공지/문자 행도 `created_at` 기준으로 날짜+시각을 표시합니다.
 */
export function formatQueueDateTime(row: any): string {
  const rawTime = String(row?.time_string || "").trim();

  const parseKstParts = (iso?: string | null) => {
    if (!iso) return null;
    const d = new Date(iso);
    if (isNaN(d.getTime())) return null;
    const kst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
    const mo = String(kst.getUTCMonth() + 1).padStart(2, "0");
    const da = String(kst.getUTCDate()).padStart(2, "0");
    const dow = WEEK_KO[kst.getUTCDay()];
    const hh = String(kst.getUTCHours()).padStart(2, "0");
    const mi = String(kst.getUTCMinutes()).padStart(2, "0");
    return { dateLabel: `${mo}/${da}(${dow})`, timeLabel: `${hh}:${mi}` };
  };

  // 1) 이미 YYYY.MM.DD 또는 YYYY-MM-DD 로 시작하는 경우 -> MM/DD(요일) + 나머지
  const ymdMatch = rawTime.match(/^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})(?:\s*(.*))?$/);
  if (ymdMatch) {
    const y = Number(ymdMatch[1]);
    const m = Number(ymdMatch[2]);
    const day = Number(ymdMatch[3]);
    const rest = (ymdMatch[4] || "").trim();
    const dt = new Date(Date.UTC(y, m - 1, day));
    const dow = !isNaN(dt.getTime()) ? WEEK_KO[dt.getUTCDay()] : "";
    const mo = String(m).padStart(2, "0");
    const da = String(day).padStart(2, "0");
    const datePrefix = dow ? `${mo}/${da}(${dow})` : `${mo}/${da}`;
    return rest ? `${datePrefix} ${rest}` : datePrefix;
  }

  // 2) 이미 MM/DD 또는 MM.DD 로 시작하는 경우
  if (/^\d{1,2}[./]\d{1,2}/.test(rawTime)) {
    return rawTime;
  }

  const createdParts = parseKstParts(row?.created_at);

  // 3) 시각만 있는 경우 (예: "17:47 (클리닉실 입실)") -> created_at KST 날짜 앞에 결합
  if (rawTime) {
    return createdParts ? `${createdParts.dateLabel} ${rawTime}` : rawTime;
  }

  // 4) time_string이 비어 있는 경우 -> created_at KST 날짜+시각
  return createdParts ? `${createdParts.dateLabel} ${createdParts.timeLabel}` : "";
}

export type QueueCategory = "ATTENDANCE" | "DESK" | "INSTRUCTOR";

export interface QueueOriginMeta {
  category: QueueCategory;
  createdById?: string;
  createdByName?: string;
}

function restoreUuidIfHex32(raw: string): string {
  const s = String(raw || "").trim();
  if (/^[0-9a-f]{32}$/i.test(s)) {
    const low = s.toLowerCase();
    return `${low.slice(0, 8)}-${low.slice(8, 12)}-${low.slice(12, 16)}-${low.slice(16, 20)}-${low.slice(20)}`;
  }
  return s;
}

/**
 * alimtalk_queue.status_label 컬럼(VARCHAR(50)) 제약을 절대 초과하지 않도록
 * 최대 48자 이내의 고정 압축 포맷(`__M:<I|D|A>:<32자ID>:<최대9자이름>`)으로 인코딩합니다.
 */
export function encodeQueueMeta(meta: QueueOriginMeta): string {
  const catCode =
    meta.category === "INSTRUCTOR"
      ? "I"
      : meta.category === "ATTENDANCE"
      ? "A"
      : "D";

  const compactId = Array.from(
    String(meta.createdById || "")
      .trim()
      .replace(/-/g, "")
      .replace(/[:\r\n]/g, "")
  )
    .slice(0, 32)
    .join("");

  const maxNameChars = Math.max(0, 48 - (COMPACT_META_PREFIX.length + 2 + compactId.length + 1));
  const compactName = Array.from(
    String(meta.createdByName || "")
      .replace(/[:\r\n]/g, "")
      .trim()
  )
    .slice(0, Math.min(9, maxNameChars))
    .join("");

  const encoded = `${COMPACT_META_PREFIX}${catCode}:${compactId}:${compactName}`;
  return Array.from(encoded).slice(0, 48).join("");
}

export function parseQueueMeta(row: any): QueueOriginMeta {
  if (!row) {
    return { category: "DESK", createdById: "", createdByName: "" };
  }

  if (isAttendanceQueueRow(row)) {
    return { category: "ATTENDANCE", createdById: "", createdByName: "출결" };
  }

  const rawLabel = typeof row.status_label === "string" ? row.status_label : "";

  if (rawLabel.startsWith(COMPACT_META_PREFIX)) {
    const body = rawLabel.slice(COMPACT_META_PREFIX.length);
    const firstColon = body.indexOf(":");
    const secondColon = firstColon >= 0 ? body.indexOf(":", firstColon + 1) : -1;
    if (firstColon >= 0 && secondColon >= 0) {
      const catCode = body.slice(0, firstColon);
      const idPart = body.slice(firstColon + 1, secondColon);
      const namePart = body.slice(secondColon + 1);
      const category: QueueCategory =
        catCode === "I" ? "INSTRUCTOR" : catCode === "A" ? "ATTENDANCE" : "DESK";
      return {
        category,
        createdById: restoreUuidIfHex32(idPart),
        createdByName: namePart,
      };
    }
  }

  if (rawLabel.startsWith(LEGACY_META_PREFIX)) {
    try {
      const parsed = JSON.parse(rawLabel.slice(LEGACY_META_PREFIX.length));
      const cat: QueueCategory =
        parsed?.cat === "INSTRUCTOR" || parsed?.cat === "ATTENDANCE" || parsed?.cat === "DESK"
          ? parsed.cat
          : "DESK";
      return {
        category: cat,
        createdById: restoreUuidIfHex32(String(parsed?.byId || "")),
        createdByName: String(parsed?.byName || ""),
      };
    } catch {
      // 파싱 실패 시 하위 추론 폴백 진행
    }
  }

  const title = String(row.preview_title || "");
  if (title.startsWith("[과제]")) {
    return { category: "INSTRUCTOR", createdById: "", createdByName: "강사" };
  }
  return { category: "DESK", createdById: "", createdByName: "" };
}

export function getDisplayStatusLabel(row: any): string {
  const raw = typeof row?.status_label === "string" ? row.status_label : "";
  if (raw.startsWith(COMPACT_META_PREFIX) || raw.startsWith(LEGACY_META_PREFIX)) return "";
  return raw;
}

export function resolveClientQueueOrigin(defaultForStaff: "DESK" | "INSTRUCTOR" = "INSTRUCTOR"): QueueOriginMeta {
  if (typeof window === "undefined") {
    return { category: defaultForStaff, createdById: "", createdByName: "" };
  }
  const instId = localStorage.getItem("logica_instructor_id") || "";
  const instName = localStorage.getItem("logica_instructor_name") || "";
  const role = (localStorage.getItem("logica_instructor_role") || "").toUpperCase();
  const pos = localStorage.getItem("logica_instructor_position") || "";

  if (defaultForStaff === "DESK") {
    return { category: "DESK", createdById: instId, createdByName: instName || "데스크" };
  }

  const isDeskOrAdmin =
    role !== "TEACHER" &&
    (["SUPER_ADMIN", "ADMIN", "MANAGER", "PRINCIPAL", "DESK", "STAFF"].includes(role) ||
      pos.includes("원장") ||
      pos.includes("실장") ||
      pos.includes("대장") ||
      pos.includes("최고관리자") ||
      pos.includes("데스크") ||
      pos.includes("행정"));

  return {
    category: isDeskOrAdmin ? "DESK" : "INSTRUCTOR",
    createdById: instId,
    createdByName: instName || (isDeskOrAdmin ? "데스크" : "강사"),
  };
}

export function buildQueueDedupSignature(row: any): string {
  const stuId = String(row?.student_id || "").trim();
  const phoneDigits = String(row?.parent_phone || "").replace(/[^0-9]/g, "");
  const tpl = String(row?.template_id || "").trim();

  if (isAttendanceTemplateId(tpl) || isAttendanceQueueRow(row)) {
    return `${stuId}|${phoneDigits}|ATT`;
  }

  const cap48 = (val: any) => Array.from(String(val || "").trim()).slice(0, 48).join("").trim();
  const title = cap48(row?.preview_title);
  const sch = cap48(row?.schedule_name);
  const appDate = cap48(row?.apply_date);
  const oldDate = cap48(row?.old_date);
  const newDate = cap48(row?.new_date);
  const details = String(row?.details || "").trim();

  return `${stuId}|${phoneDigits}|${tpl}|${title}|${sch}|${appDate}|${oldDate}|${newDate}|${details}`;
}
