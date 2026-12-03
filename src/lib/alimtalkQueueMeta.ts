// src/lib/alimtalkQueueMeta.ts
// 발송 대기열(alimtalk_queue) 출처(데스크/출결/강사) 구분 및 중복 방지 유틸리티
// - DB 스키마 변경(마이그레이션) 없이 즉시 동작하도록 비출결 행의 미사용 status_label 컬럼에 출처 메타데이터를 안전하게 인코딩합니다.

export const ATTENDANCE_TEMPLATE_ID = "KA01TP260921034958500GAtQOl600yJ";
const META_PREFIX = "__META__:";

export type QueueCategory = "ATTENDANCE" | "DESK" | "INSTRUCTOR";

export interface QueueOriginMeta {
  category: QueueCategory;
  createdById?: string;
  createdByName?: string;
}

export function encodeQueueMeta(meta: QueueOriginMeta): string {
  return `${META_PREFIX}${JSON.stringify({
    cat: meta.category,
    byId: meta.createdById || "",
    byName: meta.createdByName || "",
  })}`;
}

export function parseQueueMeta(row: any): QueueOriginMeta {
  if (!row) {
    return { category: "DESK", createdById: "", createdByName: "" };
  }

  if (row.template_id === ATTENDANCE_TEMPLATE_ID) {
    return { category: "ATTENDANCE", createdById: "", createdByName: "출결" };
  }

  const rawLabel = typeof row.status_label === "string" ? row.status_label : "";
  if (rawLabel.startsWith(META_PREFIX)) {
    try {
      const parsed = JSON.parse(rawLabel.slice(META_PREFIX.length));
      const cat: QueueCategory =
        parsed?.cat === "INSTRUCTOR" || parsed?.cat === "ATTENDANCE" || parsed?.cat === "DESK"
          ? parsed.cat
          : "DESK";
      return {
        category: cat,
        createdById: String(parsed?.byId || ""),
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
  if (raw.startsWith(META_PREFIX)) return "";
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

  if (tpl === ATTENDANCE_TEMPLATE_ID) {
    return `${stuId}|${phoneDigits}|ATT`;
  }

  const title = String(row?.preview_title || "").trim();
  const sch = String(row?.schedule_name || "").trim();
  const appDate = String(row?.apply_date || "").trim();
  const oldDate = String(row?.old_date || "").trim();
  const newDate = String(row?.new_date || "").trim();
  const details = String(row?.details || "").trim();

  return `${stuId}|${phoneDigits}|${tpl}|${title}|${sch}|${appDate}|${oldDate}|${newDate}|${details}`;
}
