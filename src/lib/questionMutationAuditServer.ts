// src/lib/questionMutationAuditServer.ts
// 문제은행(question_db) 권한 기반 인플레이스 수정 · 잠금 우회 · 상세 감사 로깅 통합 서버 엔진
//
// 핵심 정책:
// 1) 권한 관리(/permission)의 세부 액션 권한(action_add_question, action_delete_question,
//    action_edit_question, action_generate_twins 등)이 부여된 역할은 잠긴 문항(content_locked=true)도
//    복제 없이 제자리에서 안전하게 수정할 수 있습니다.
// 2) 최고관리자(SUPER_ADMIN / 직책 '최고관리자'·'대장')가 수행한 수정·추가·삭제는
//    DB 트리거 자동 로그를 포함해 어떤 수정 이력도 남기지 않습니다.
// 3) 최고관리자 외의 모든 계정(원장·부원장·실장·강사·조교·본사 일반 직원 등)이 수행한 변경은
//    누가·언제·어느 화면에서·어떤 문항의 무엇을(수정 전 vs 수정 후) 바꿨는지 세세하게 기록합니다.

import type { NextRequest } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getClinicServiceClient } from "@/lib/clinicServerClients";
import { isLockedQuestionError } from "@/lib/questionDbRow";

export type QuestionAuditChangeKind =
  | "QUESTION_EDIT"
  | "IMAGE_EDIT"
  | "TAXONOMY_EDIT"
  | "LATEX_AI_FIX"
  | "QUESTION_CREATE"
  | "QUESTION_CLONE"
  | "TWIN_CREATE"
  | "QUESTION_HIDE"
  | "QUESTION_DELETE"
  | "BOOK_RENAME"
  | "DISPUTE_RESOLVE"
  | "REVISION_CREATE"
  | "BULK_UPLOAD"
  | "TWIN_VERIFY";

export interface QuestionMutationActor {
  instructorId: string;
  name: string;
  roleUpper: string;
  position: string;
  tenantId: string | null;
  tenantName: string;
  isStrictSuperAdmin: boolean;
  allowedMenus: string[];
  db: SupabaseClient; // service_role client
}

export interface ResolvedQuestionPerms {
  accessEditor: boolean;
  accessTaxonomyWorkbench: boolean;
  accessTwinReview: boolean;
  accessRecentQuestions: boolean;
  add: boolean;
  delete: boolean;
  edit: boolean;
  twinFactory: boolean;
  twinExam: boolean;
  qdbUpload: boolean;
  disputes: boolean;
  viewHistory: boolean;
}

export const QUESTION_FIELD_LABELS: Record<string, string> = {
  question: "문제 발문",
  question_2: "하단 추가 발문",
  answer: "정답",
  options: "객관식 보기",
  explanation: "해설",
  solution: "풀이",
  step_1_concept: "1단계 (핵심 개념)",
  step_2_approach: "2단계 (접근 전략)",
  step_3_process: "3단계 (풀이 과정)",
  step_4_conclusion: "4단계 (결론 · 답)",
  image_url: "문제 이미지 1",
  image_2_url: "문제 이미지 2",
  answer_image_url: "정답 이미지 1",
  answer_image_2_url: "정답 이미지 2",
  image_box: "문제 이미지 1 배율·영역",
  image_2_box: "문제 이미지 2 배율·영역",
  answer_image_box: "정답 이미지 배율·영역",
  taxonomy_id: "분류 코드 (Taxonomy)",
  item_id: "말단 세부유형 코드 (Item)",
  taxonomy_name: "분류 단원명",
  sub_taxonomy_id: "보조 분류 코드",
  sub_taxonomy_name: "보조 분류명",
  thk_taxonomy_id: "사고력 분류 코드",
  thk_taxonomy_name: "사고력 분류명",
  difficulty: "난이도",
  solving_probability: "예상 정답률(%)",
  final_printed_page: "인쇄 쪽(p)",
  question_number: "문항 번호",
  sub_num: "소문항 번호",
  book_name: "교재명",
  source_book_name: "원본 교재명",
  source_question_id: "출처 원본 문항 ID",
  derivation_type: "파생 유형",
  is_hidden: "출제 숨김 여부",
  visual_desc: "시각 요소 설명",
  is_human_verified: "사람 검수 여부",
  twin_verification: "쌍둥이·유사 3단계 검수",
};

const TRACKED_DIFF_FIELDS = Object.keys(QUESTION_FIELD_LABELS).filter(
  (k) => k !== "twin_verification"
);

const ROLE_KOREAN_NAMES: Record<string, string> = {
  SUPER_ADMIN: "최고관리자",
  HQ: "본사관리",
  ADMIN: "원장",
  VICE_ADMIN: "부원장",
  MANAGER: "실장",
  TEACHER: "전임강사",
  PART_TEACHER: "파트강사",
  TA: "조교",
  GUEST: "체험계정",
};

export function formatRoleDisplay(roleUpper: string, position?: string | null): string {
  const pos = String(position || "").trim();
  const base = ROLE_KOREAN_NAMES[roleUpper] || roleUpper || "교직원";
  if (pos && pos !== base) return `${pos} (${base})`;
  return pos || base;
}

export function extractBearerOrCookieToken(req: NextRequest): string | null {
  const authHeader = req.headers.get("authorization") || "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const tok = authHeader.slice(7).trim();
    if (tok && tok !== "undefined" && tok !== "null") return tok;
  }
  const cookieTok = req.cookies.get("sb-access-token")?.value;
  if (cookieTok && cookieTok.trim()) return cookieTok.trim();

  try {
    const allCookies = req.cookies.getAll();
    const authCookie = allCookies.find(
      (c) => c.name.startsWith("sb-") && c.name.endsWith("-auth-token")
    );
    if (authCookie?.value) {
      const parsed = JSON.parse(authCookie.value);
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0].trim()) {
        return parsed[0].trim();
      }
      if (parsed && typeof parsed.access_token === "string" && parsed.access_token.trim()) {
        return parsed.access_token.trim();
      }
    }
  } catch {}

  return null;
}

export function checkIsStrictSuperAdmin(role?: string | null, position?: string | null): boolean {
  const roleUpper = String(role || "").trim().toUpperCase();
  const pos = String(position || "").trim();
  if (roleUpper === "TEACHER") return false;
  return (
    roleUpper === "SUPER_ADMIN" ||
    pos.includes("최고관리자") ||
    pos.includes("대장")
  );
}

export function resolveQuestionPerms(actor: QuestionMutationActor): ResolvedQuestionPerms {
  if (actor.isStrictSuperAdmin) {
    return {
      accessEditor: true,
      accessTaxonomyWorkbench: true,
      accessTwinReview: true,
      accessRecentQuestions: true,
      add: true,
      delete: true,
      edit: true,
      twinFactory: true,
      twinExam: true,
      qdbUpload: true,
      disputes: true,
      viewHistory: true,
    };
  }
  if (actor.roleUpper === "GUEST") {
    return {
      accessEditor: false,
      accessTaxonomyWorkbench: false,
      accessTwinReview: false,
      accessRecentQuestions: true,
      add: false,
      delete: false,
      edit: false,
      twinFactory: false,
      twinExam: false,
      qdbUpload: false,
      disputes: false,
      viewHistory: false,
    };
  }
  const menus = actor.allowedMenus;
  const hasAll = menus.includes("ALL");
  const pos = actor.position;
  const isPrincipal =
    actor.roleUpper === "ADMIN" || (pos.includes("원장") && !pos.includes("부원장"));

  return {
    accessEditor: hasAll || menus.includes("/taxonomy-editor"),
    accessTaxonomyWorkbench: false,
    accessTwinReview:
      hasAll || menus.includes("/twin-review") || menus.includes("/taxonomy-editor"),
    accessRecentQuestions:
      hasAll ||
      menus.includes("/recent-questions") ||
      menus.includes("/twin-review") ||
      menus.includes("/taxonomy-editor"),
    add: hasAll || menus.includes("action_add_question"),
    delete: hasAll || menus.includes("action_delete_question"),
    edit: hasAll || menus.includes("action_edit_question"),
    twinFactory: hasAll || menus.includes("action_generate_twins"),
    twinExam:
      hasAll ||
      menus.includes("action_generate_twins_exam") ||
      menus.includes("action_generate_twins"),
    qdbUpload: hasAll || menus.includes("/qdb-upload"),
    disputes:
      hasAll ||
      isPrincipal ||
      menus.includes("/question-disputes") ||
      menus.includes("action_edit_question"),
    viewHistory:
      hasAll ||
      isPrincipal ||
      menus.includes("/question-edit-history"),
  };
}

export async function authenticateQuestionActor(
  req: NextRequest,
  explicitToken?: string | null
): Promise<
  | { ok: true; actor: QuestionMutationActor; perms: ResolvedQuestionPerms }
  | { ok: false; status: number; error: string }
> {
  const token = String(explicitToken || extractBearerOrCookieToken(req) || "").trim();
  if (!token || token === "undefined" || token === "null") {
    return { ok: false, status: 401, error: "교직원 로그인이 필요합니다." };
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  const db = getClinicServiceClient();
  if (!url || !anonKey || !db) {
    return {
      ok: false,
      status: 500,
      error: "서버 DB 설정(SUPABASE_SERVICE_ROLE_KEY)이 누락되었습니다.",
    };
  }

  const userScoped = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: userData, error: userErr } = await userScoped.auth.getUser(token);
  const userId = userData?.user?.id;
  if (userErr || !userId) {
    return { ok: false, status: 401, error: "만료되었거나 유효하지 않은 로그인 세션입니다." };
  }

  const { data: inst, error: instErr } = await db
    .from("instructor")
    .select("*")
    .eq("instructor_id", userId)
    .maybeSingle();

  if (instErr || !inst) {
    return { ok: false, status: 403, error: "교직원 계정만 이용할 수 있습니다." };
  }

  const st = String(inst.status || "재직").trim();
  if ((inst as any).deleted_at || ["퇴직", "퇴사", "가입대기", "정지"].includes(st)) {
    return { ok: false, status: 403, error: "비활성 교직원 계정입니다." };
  }

  const roleUpper = String(inst.role || "").trim().toUpperCase();
  const position = String(inst.position || "").trim();
  const tenantId = inst.tenant_id ? String(inst.tenant_id).trim() : null;
  const isStrictSuperAdmin = checkIsStrictSuperAdmin(roleUpper, position);

  let tenantName = "소속 미지정";
  let allowedMenus: string[] = [];

  if (tenantId) {
    const [tenantRes, permRes] = await Promise.all([
      db.from("academy_tenant").select("name").eq("tenant_id", tenantId).maybeSingle(),
      roleUpper
        ? db
            .from("tenant_role_permissions")
            .select("allowed_menus")
            .eq("tenant_id", tenantId)
            .eq("role_name", roleUpper)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);
    if (tenantRes.data?.name) {
      tenantName = String(tenantRes.data.name).trim();
    }
    if (Array.isArray(permRes.data?.allowed_menus)) {
      allowedMenus = permRes.data!.allowed_menus.map((m: any) => String(m));
    }
  }

  const actor: QuestionMutationActor = {
    instructorId: String(inst.instructor_id),
    name: String(inst.name || "교직원").trim(),
    roleUpper,
    position,
    tenantId,
    tenantName,
    isStrictSuperAdmin,
    allowedMenus,
    db,
  };

  return { ok: true, actor, perms: resolveQuestionPerms(actor) };
}

function canonicalizeFieldValue(field: string, val: any): string {
  if (val === undefined || val === null || val === "") return "";
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "number") return Number.isFinite(val) ? String(val) : "";
  if (
    field === "image_box" ||
    field === "image_2_box" ||
    field === "answer_image_box" ||
    field === "options"
  ) {
    let obj = val;
    for (let i = 0; i < 3; i++) {
      if (typeof obj === "string") {
        const trimmed = obj.trim();
        if (!trimmed || trimmed === "null" || trimmed === "undefined") return "";
        try {
          obj = JSON.parse(trimmed);
        } catch {
          return trimmed;
        }
      } else {
        break;
      }
    }
    if (!obj || (typeof obj === "object" && Object.keys(obj).length === 0)) return "";
    if (typeof obj === "object" && !Array.isArray(obj)) {
      const sortedKeys = Object.keys(obj).sort();
      const norm: Record<string, any> = {};
      for (const k of sortedKeys) norm[k] = obj[k];
      return JSON.stringify(norm);
    }
    return JSON.stringify(obj);
  }
  return String(val).trim();
}

function sanitizeDisplayValue(val: any): any {
  if (val === undefined || val === "") return null;
  if (typeof val === "string") {
    const t = val.trim();
    return t === "" ? null : val;
  }
  return val;
}

export function computeQuestionFieldDiffs(
  beforeRow: Record<string, any> | null,
  patch: Record<string, any>
): {
  changedFields: string[];
  oldValues: Record<string, any>;
  newValues: Record<string, any>;
} {
  const changedFields: string[] = [];
  const oldValues: Record<string, any> = {};
  const newValues: Record<string, any> = {};

  for (const key of Object.keys(patch)) {
    if (!TRACKED_DIFF_FIELDS.includes(key)) continue;
    const prevVal = beforeRow ? beforeRow[key] : null;
    const nextVal = patch[key];
    const cPrev = canonicalizeFieldValue(key, prevVal);
    const cNext = canonicalizeFieldValue(key, nextVal);
    if (cPrev !== cNext) {
      changedFields.push(key);
      oldValues[key] = sanitizeDisplayValue(prevVal);
      newValues[key] = sanitizeDisplayValue(nextVal);
    }
  }

  return { changedFields, oldValues, newValues };
}

export function buildQuestionSnapshotMeta(row: Record<string, any> | null | undefined) {
  if (!row) return null;
  return {
    book_name: row.book_name || row.source_book_name || null,
    source_book_name: row.source_book_name || row.book_name || null,
    page_number: row.final_printed_page ?? row.detected_page_num ?? null,
    question_number: row.question_number ?? null,
    sub_num: row.sub_num ?? 0,
    taxonomy_id: row.taxonomy_id ?? null,
    taxonomy_name: row.taxonomy_name ?? null,
    difficulty: row.difficulty ?? null,
    content_locked: Boolean(row.content_locked),
  };
}

function formatQuestionLocator(snap: ReturnType<typeof buildQuestionSnapshotMeta>): string {
  if (!snap) return "문항";
  const parts: string[] = [];
  if (snap.book_name) parts.push(String(snap.book_name));
  if (snap.page_number) parts.push(`p.${snap.page_number}`);
  if (snap.question_number) {
    const sub = Number(snap.sub_num || 0);
    parts.push(sub > 0 ? `${snap.question_number}-(${sub})` : `${snap.question_number}번`);
  }
  return parts.join(" ") || "문항";
}

export async function getLatestLogIdForQuestion(
  db: SupabaseClient,
  questionId: string
): Promise<number> {
  try {
    const { data } = await db
      .from("question_revision_log")
      .select("log_id")
      .eq("question_id", String(questionId))
      .order("log_id", { ascending: false })
      .limit(1);
    if (Array.isArray(data) && data.length > 0) {
      return Number(data[0].log_id) || 0;
    }
  } catch {}
  return 0;
}

export async function deleteTriggerLogsAfter(
  db: SupabaseClient,
  questionId: string,
  afterLogId: number
): Promise<void> {
  try {
    await db
      .from("question_revision_log")
      .delete()
      .eq("question_id", String(questionId))
      .gt("log_id", afterLogId);
  } catch {}
}

export async function insertDetailedAuditLog(params: {
  actor: QuestionMutationActor;
  questionId: string;
  changeKind: QuestionAuditChangeKind;
  actionLabel: string;
  sourceScreen: string;
  sourceLabel: string;
  changedFields: string[];
  oldValues: Record<string, any> | null;
  newValues: Record<string, any> | null;
  questionSnapshot: ReturnType<typeof buildQuestionSnapshotMeta>;
  extraNote?: string;
}): Promise<void> {
  const { actor } = params;
  // 🌟 최고관리자의 수정·추가·삭제 이력은 절대 남기지 않음
  if (actor.isStrictSuperAdmin) {
    return;
  }

  const fieldLabels = params.changedFields.map((f) => QUESTION_FIELD_LABELS[f] || f);
  const locator = formatQuestionLocator(params.questionSnapshot);
  const summaryParts = [`[${params.sourceLabel}]`, locator, `· ${params.actionLabel}`];
  if (fieldLabels.length > 0) {
    summaryParts.push(`(${fieldLabels.slice(0, 6).join(", ")}${fieldLabels.length > 6 ? ` 외 ${fieldLabels.length - 6}건` : ""})`);
  }
  if (params.extraNote) {
    summaryParts.push(`— ${params.extraNote}`);
  }

  const roleDisp = formatRoleDisplay(actor.roleUpper, actor.position);
  const changedByStr = `${actor.name} (${roleDisp} · ${actor.tenantName})`;

  const payloadNewValues: Record<string, any> = {
    ...(params.newValues || {}),
    _meta: {
      v: 2,
      actor_id: actor.instructorId,
      actor_name: actor.name,
      actor_role: actor.roleUpper,
      actor_position: actor.position || ROLE_KOREAN_NAMES[actor.roleUpper] || "",
      actor_role_display: roleDisp,
      tenant_id: actor.tenantId,
      tenant_name: actor.tenantName,
      source_screen: params.sourceScreen,
      source_label: params.sourceLabel,
      action_label: params.actionLabel,
      changed_fields: params.changedFields,
      changed_field_labels: fieldLabels,
      question_snapshot: params.questionSnapshot,
      note: params.extraNote || null,
    },
  };

  try {
    await actor.db.from("question_revision_log").insert({
      question_id: String(params.questionId),
      change_kind: params.changeKind,
      old_values: params.oldValues || {},
      new_values: payloadNewValues,
      reason: summaryParts.join(" ").slice(0, 500),
      changed_by: changedByStr.slice(0, 200),
    });
  } catch (err: any) {
    console.warn("[questionMutationAuditServer] 감사 로그 기록 실패:", err?.message || err);
  }
}

let authorizedPatchRpcMissing = false;

const QUESTION_DB_VARCHAR_OR_TEXT_COLS = new Set([
  "question",
  "question_2",
  "answer",
  "explanation",
  "solution",
  "step_1_concept",
  "step_2_approach",
  "step_3_process",
  "step_4_conclusion",
  "image_url",
  "image_2_url",
  "answer_image_url",
  "answer_image_2_url",
  "visual_desc",
  "difficulty",
  "final_printed_page",
  "question_number",
  "taxonomy_id",
  "item_id",
  "taxonomy_name",
  "sub_taxonomy_id",
  "sub_taxonomy_name",
  "thk_taxonomy_id",
  "thk_taxonomy_name",
  "target_grade_code",
  "book_name",
  "source_book_name",
  "derivation_type",
  "parent_question_id",
  "origin_question_id",
  "source_question_id",
]);

const QUESTION_DB_INT_COLS = new Set([
  "solving_probability",
  "ai_solving_probability",
  "detected_page_num",
  "sub_num",
  "sub_sub_num",
  "calibrated_sample_count",
]);

const QUESTION_DB_BOOL_COLS = new Set([
  "has_visual",
  "is_hidden",
  "is_human_verified",
  "is_new_trend",
  "ai_gradable",
  "solution_grounded",
]);

const QUESTION_DB_JSONB_COLS = new Set([
  "options",
  "image_box",
  "answer_image_box",
  "raw_source_tags",
  "parent_relations",
  "related_question_ids",
  "tutor_hints",
  "visual_spec",
]);

function normalizeQuestionDbPatchTypes(rawPatch: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [key, val] of Object.entries(rawPatch)) {
    if (val === undefined) continue;

    // image_2_box 는 question_db 에서 jsonb 가 아니라 text 컬럼
    if (key === "image_2_box") {
      if (val === null || val === "") {
        out[key] = null;
      } else if (typeof val === "string") {
        const trimmed = val.trim();
        out[key] = !trimmed || trimmed === "null" || trimmed === "undefined" ? null : trimmed;
      } else {
        out[key] = JSON.stringify(val);
      }
      continue;
    }

    if (QUESTION_DB_JSONB_COLS.has(key)) {
      if (val === null || val === "") {
        out[key] = null;
      } else if (typeof val === "string") {
        const trimmed = val.trim();
        if (!trimmed || trimmed === "null" || trimmed === "undefined") {
          out[key] = null;
        } else {
          try {
            out[key] = JSON.parse(trimmed);
          } catch {
            out[key] = null;
          }
        }
      } else {
        out[key] = val;
      }
      continue;
    }

    if (QUESTION_DB_INT_COLS.has(key)) {
      if (val === null || String(val).trim() === "") {
        out[key] = key === "sub_num" ? 0 : null;
      } else {
        const num = Number(val);
        out[key] = Number.isFinite(num) ? Math.round(num) : key === "sub_num" ? 0 : null;
      }
      continue;
    }

    if (QUESTION_DB_BOOL_COLS.has(key)) {
      if (val === null && (key === "ai_gradable" || key === "solution_grounded")) {
        out[key] = null;
      } else if (typeof val === "string") {
        const lower = val.trim().toLowerCase();
        out[key] = lower === "true" || lower === "1" || lower === "t";
      } else {
        out[key] = Boolean(val);
      }
      continue;
    }

    if (QUESTION_DB_VARCHAR_OR_TEXT_COLS.has(key)) {
      if (val === null) {
        out[key] = null;
      } else if (key === "final_printed_page") {
        const s = String(val).trim();
        out[key] = s === "" ? null : s;
      } else {
        out[key] = typeof val === "string" ? val : String(val);
      }
      continue;
    }

    out[key] = val;
  }
  return out;
}

/**
 * 잠긴 문항(content_locked=true) 포함 모든 question_db 컬럼을 복제 없이 제자리(in-place) 업데이트합니다.
 * - 잠겨 있지 않은 문항(새로 생성한 문항 포함): 일반 service_role 직접 UPDATE 로 즉시 처리 (RPC 불필요)
 * - 잠긴 문항 1순위: authorized_apply_question_patch RPC (마이그레이션 적용 환경)
 * - 잠긴 문항 2순위: 기존 운영 DB RPC(correct_locked_question + overwrite_question_images_from_ingest) + service_role 직접 업데이트 조합
 * - 과정에서 DB 트리거가 자동 생성한 임시 로그를 즉시 정리하여 최고관리자 무로그 및 일반 사용자 중복 로그 방지를 보장합니다.
 */
export async function applyInPlaceQuestionDbPatch(params: {
  db: SupabaseClient;
  questionId: string;
  beforeRow: Record<string, any>;
  updateData: Record<string, any>;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { db, questionId, beforeRow, updateData } = params;
  const rawCopy: Record<string, any> = { ...updateData };
  delete rawCopy.question_id;
  delete rawCopy.created_at;
  const cleanPatch = normalizeQuestionDbPatchTypes(rawCopy);

  if (
    Object.prototype.hasOwnProperty.call(cleanPatch, "image_url") ||
    Object.prototype.hasOwnProperty.call(cleanPatch, "image_2_url")
  ) {
    const nextImg1 = Object.prototype.hasOwnProperty.call(cleanPatch, "image_url")
      ? cleanPatch.image_url
      : beforeRow.image_url;
    const nextImg2 = Object.prototype.hasOwnProperty.call(cleanPatch, "image_2_url")
      ? cleanPatch.image_2_url
      : beforeRow.image_2_url;
    cleanPatch.has_visual = Boolean(
      (nextImg1 && String(nextImg1).trim()) || (nextImg2 && String(nextImg2).trim())
    );
  }

  const prevLogId = await getLatestLogIdForQuestion(db, questionId);

  try {
    // 1) 잠겨 있지 않은 문항(새로 생성한 문항 포함)은 RPC를 거치지 않고 일반 service_role UPDATE 로 즉시 완료
    if (!beforeRow.content_locked) {
      let { error: updErr } = await db
        .from("question_db")
        .update({ ...cleanPatch, updated_at: new Date().toISOString() })
        .eq("question_id", questionId);
      if (
        updErr &&
        Object.prototype.hasOwnProperty.call(cleanPatch, "source_question_id") &&
        String(updErr.message || "").includes("source_question_id")
      ) {
        const retryPatch = { ...cleanPatch };
        delete retryPatch.source_question_id;
        updErr = (
          await db
            .from("question_db")
            .update({ ...retryPatch, updated_at: new Date().toISOString() })
            .eq("question_id", questionId)
        ).error;
      }
      await deleteTriggerLogsAfter(db, questionId, prevLogId);
      if (updErr) return { ok: false, error: updErr.message };
      return { ok: true };
    }

    // 2) 잠긴 문항: 신규 통합 RPC 시도
    if (!authorizedPatchRpcMissing) {
      const { error: rpcErr } = await db.rpc("authorized_apply_question_patch", {
        p_question_id: String(questionId),
        p_patch: cleanPatch,
      });
      if (!rpcErr) {
        // 구버전 authorized_apply_question_patch 배포본에 is_human_verified / raw_source_tags / item_id / target_grade_code / source_question_id 컬럼이 없을 수 있으므로 보강 반영 (잠금 트리거 대상 아님)
        const postRpcMetaPatch: Record<string, any> = {};
        if (Object.prototype.hasOwnProperty.call(cleanPatch, "is_human_verified")) {
          postRpcMetaPatch.is_human_verified = Boolean(cleanPatch.is_human_verified);
        }
        if (Object.prototype.hasOwnProperty.call(cleanPatch, "raw_source_tags")) {
          postRpcMetaPatch.raw_source_tags = cleanPatch.raw_source_tags;
        }
        if (Object.prototype.hasOwnProperty.call(cleanPatch, "item_id")) {
          postRpcMetaPatch.item_id = cleanPatch.item_id;
        }
        if (Object.prototype.hasOwnProperty.call(cleanPatch, "target_grade_code")) {
          postRpcMetaPatch.target_grade_code = cleanPatch.target_grade_code;
        }
        if (Object.prototype.hasOwnProperty.call(cleanPatch, "source_question_id")) {
          postRpcMetaPatch.source_question_id = cleanPatch.source_question_id;
        }
        if (Object.keys(postRpcMetaPatch).length > 0) {
          let { error: metaErr } = await db
            .from("question_db")
            .update({ ...postRpcMetaPatch, updated_at: new Date().toISOString() })
            .eq("question_id", questionId);
          if (
            metaErr &&
            (Object.prototype.hasOwnProperty.call(postRpcMetaPatch, "item_id") ||
              Object.prototype.hasOwnProperty.call(postRpcMetaPatch, "target_grade_code") ||
              Object.prototype.hasOwnProperty.call(postRpcMetaPatch, "source_question_id"))
          ) {
            const safeFallbackPatch = { ...postRpcMetaPatch };
            delete safeFallbackPatch.item_id;
            delete safeFallbackPatch.target_grade_code;
            delete safeFallbackPatch.source_question_id;
            metaErr =
              Object.keys(safeFallbackPatch).length > 0
                ? (
                    await db
                      .from("question_db")
                      .update({ ...safeFallbackPatch, updated_at: new Date().toISOString() })
                      .eq("question_id", questionId)
                  ).error
                : null;
          }
          if (metaErr) {
            await deleteTriggerLogsAfter(db, questionId, prevLogId);
            return { ok: false, error: metaErr.message };
          }
        }
        await deleteTriggerLogsAfter(db, questionId, prevLogId);
        return { ok: true };
      }
      const msg = String(rpcErr.message || "");
      const code = String(rpcErr.code || "");
      if (
        code === "42883" ||
        code === "PGRST202" ||
        code === "42804" ||
        /authorized_apply_question_patch|cannot be matched/i.test(msg)
      ) {
        // 미적용 또는 구버전 타입 불일치(42804) RPC 환경일 경우 아래 다단계 폴백으로 자동 전환
        authorizedPatchRpcMissing = true;
      } else {
        await deleteTriggerLogsAfter(db, questionId, prevLogId);
        return { ok: false, error: msg };
      }
    }

    // 3) 잠긴 문항 폴백: 본문/정답/보기 -> correct_locked_question RPC
    const lockedCorePatch: Record<string, any> = {};
    for (const k of ["question", "answer", "options"] as const) {
      if (
        Object.prototype.hasOwnProperty.call(cleanPatch, k) &&
        canonicalizeFieldValue(k, cleanPatch[k]) !== canonicalizeFieldValue(k, beforeRow[k])
      ) {
        lockedCorePatch[k] = cleanPatch[k];
      }
    }

    if (Object.keys(lockedCorePatch).length > 0) {
      const { error: corrErr } = await db.rpc("correct_locked_question", {
        p_question_id: String(questionId),
        p_patch: lockedCorePatch,
        p_reason: "authorized_in_place_edit",
        p_changed_by: "__ephemeral__",
      });
      if (corrErr) {
        await deleteTriggerLogsAfter(db, questionId, prevLogId);
        return { ok: false, error: corrErr.message };
      }
    }

    // 4) 잠긴 문항 이미지 슬롯 폴백
    const remainingPatch: Record<string, any> = { ...cleanPatch };
    delete remainingPatch.question;
    delete remainingPatch.answer;
    delete remainingPatch.options;

    const img1Changed =
      Object.prototype.hasOwnProperty.call(remainingPatch, "image_url") &&
      canonicalizeFieldValue("image_url", remainingPatch.image_url) !==
        canonicalizeFieldValue("image_url", beforeRow.image_url);
    const img2Changed =
      Object.prototype.hasOwnProperty.call(remainingPatch, "image_2_url") &&
      canonicalizeFieldValue("image_2_url", remainingPatch.image_2_url) !==
        canonicalizeFieldValue("image_2_url", beforeRow.image_2_url);

    if (img1Changed || img2Changed) {
      let targetImg1 = Object.prototype.hasOwnProperty.call(remainingPatch, "image_url")
        ? remainingPatch.image_url
        : beforeRow.image_url;
      let targetImg2 = Object.prototype.hasOwnProperty.call(remainingPatch, "image_2_url")
        ? remainingPatch.image_2_url
        : beforeRow.image_2_url;

      // image_url 만 비우고 image_2_url 이 남아 있는 경우 슬롯 1로 승격하여 트리거 제약 회피
      if ((!targetImg1 || !String(targetImg1).trim()) && targetImg2 && String(targetImg2).trim()) {
        targetImg1 = targetImg2;
        targetImg2 = null;
        remainingPatch.image_url = targetImg1;
        remainingPatch.image_2_url = null;
        if (remainingPatch.image_2_box && !remainingPatch.image_box) {
          remainingPatch.image_box =
            typeof remainingPatch.image_2_box === "string"
              ? (() => {
                  try {
                    return JSON.parse(remainingPatch.image_2_box);
                  } catch {
                    return null;
                  }
                })()
              : remainingPatch.image_2_box;
          remainingPatch.image_2_box = null;
        }
      }

      if (targetImg1 && String(targetImg1).trim()) {
        const imgRpcPayload: Record<string, any> = {
          image_url: String(targetImg1).trim(),
          image_2_url: targetImg2 ? String(targetImg2).trim() : "",
        };
        if (Object.prototype.hasOwnProperty.call(remainingPatch, "image_box")) {
          imgRpcPayload.image_box = remainingPatch.image_box;
        }
        if (Object.prototype.hasOwnProperty.call(remainingPatch, "image_2_box")) {
          imgRpcPayload.image_2_box = remainingPatch.image_2_box;
        }
        const { error: imgRpcErr } = await db.rpc("overwrite_question_images_from_ingest", {
          p_question_id: String(questionId),
          p_patch: imgRpcPayload,
          p_changed_by: "__ephemeral__",
        });
        if (!imgRpcErr) {
          delete remainingPatch.image_url;
          delete remainingPatch.image_2_url;
        }
      }
    }

    if (Object.keys(remainingPatch).length > 0) {
      const { error: remErr } = await db
        .from("question_db")
        .update({ ...remainingPatch, updated_at: new Date().toISOString() })
        .eq("question_id", questionId);
      if (remErr) {
        if (isLockedQuestionError(remErr)) {
          await deleteTriggerLogsAfter(db, questionId, prevLogId);
          return {
            ok: false,
            error:
              "잠긴 문항의 기본 이미지를 완전히 비우려면 Supabase SQL Editor에서 20261218090000_authorized_question_edit_and_audit.sql 마이그레이션을 1회 실행해 주세요.",
          };
        }
        await deleteTriggerLogsAfter(db, questionId, prevLogId);
        return { ok: false, error: remErr.message };
      }
    }

    await deleteTriggerLogsAfter(db, questionId, prevLogId);
    return { ok: true };
  } catch (err: any) {
    await deleteTriggerLogsAfter(db, questionId, prevLogId);
    return { ok: false, error: err?.message || "문항 업데이트 중 오류가 발생했습니다." };
  }
}

export async function syncTextbookQuestionAfterPatch(params: {
  db: SupabaseClient;
  questionId: string;
  updateData: Record<string, any>;
  textbookUpdateData?: Record<string, any>;
}): Promise<void> {
  const { db, questionId, updateData, textbookUpdateData } = params;
  try {
    const { data: tqRows } = await db
      .from("textbook_question")
      .select("tq_id, raw_metadata")
      .eq("question_id", questionId);

    const directTqCols: Record<string, any> = { ...(textbookUpdateData || {}) };
    if (Object.prototype.hasOwnProperty.call(updateData, "question")) {
      directTqCols.question = updateData.question;
    }
    if (Object.prototype.hasOwnProperty.call(updateData, "answer")) {
      directTqCols.answer = updateData.answer;
    }
    if (Object.prototype.hasOwnProperty.call(updateData, "taxonomy_id")) {
      directTqCols.taxonomy_id = updateData.taxonomy_id;
    }
    if (
      Object.prototype.hasOwnProperty.call(updateData, "final_printed_page") &&
      updateData.final_printed_page !== null &&
      updateData.final_printed_page !== undefined
    ) {
      const pNum = Number(updateData.final_printed_page);
      if (Number.isFinite(pNum) && pNum > 0) directTqCols.page_number = pNum;
    }
    if (
      Object.prototype.hasOwnProperty.call(updateData, "question_number") &&
      updateData.question_number
    ) {
      directTqCols.question_number = String(updateData.question_number);
    }

    const metaSyncKeys = [
      "question",
      "question_2",
      "answer",
      "explanation",
      "solution",
      "step_1_concept",
      "step_2_approach",
      "step_3_process",
      "step_4_conclusion",
      "image_url",
      "image_2_url",
      "answer_image_url",
      "answer_image_2_url",
      "image_box",
      "image_2_box",
      "answer_image_box",
      "visual_desc",
    ];
    const hasMetaChange = metaSyncKeys.some((k) =>
      Object.prototype.hasOwnProperty.call(updateData, k)
    );

    if (!Array.isArray(tqRows) || tqRows.length === 0) {
      if (Object.keys(directTqCols).length > 0) {
        await db.from("textbook_question").update(directTqCols).eq("question_id", questionId);
      }
      return;
    }

    if (!hasMetaChange) {
      if (Object.keys(directTqCols).length > 0) {
        await db.from("textbook_question").update(directTqCols).eq("question_id", questionId);
      }
      return;
    }

    for (const row of tqRows) {
      let meta: Record<string, any> = {};
      if (row.raw_metadata) {
        if (typeof row.raw_metadata === "string") {
          try {
            meta = JSON.parse(row.raw_metadata) || {};
          } catch {
            meta = {};
          }
        } else if (typeof row.raw_metadata === "object") {
          meta = { ...row.raw_metadata };
        }
      }

      for (const k of metaSyncKeys) {
        if (!Object.prototype.hasOwnProperty.call(updateData, k)) continue;
        const val = updateData[k];
        meta[k] = val === "" ? null : val;
        if (k === "question") {
          delete meta.question_with_visual_text;
        }
        if (k === "image_url") {
          meta.imageUrl = val === "" ? null : val;
          const isDeleted = !val || String(val).trim() === "";
          meta.image_deleted = isDeleted;
          if (!isDeleted) meta._dropped_images = false;
        }
        if (k === "image_2_url") {
          meta.image2Url = val === "" ? null : val;
          const isDeleted2 = !val || String(val).trim() === "";
          meta.image_2_deleted = isDeleted2;
          if (!isDeleted2) meta._dropped_images = false;
        }
        if (k === "answer_image_url") {
          meta.answerImageUrl = val === "" ? null : val;
          meta.answer_image_deleted = !val || String(val).trim() === "";
        }
        if (k === "answer_image_2_url") {
          meta.answerImage2Url = val === "" ? null : val;
          meta.answer_image_2_deleted = !val || String(val).trim() === "";
        }
      }

      await db
        .from("textbook_question")
        .update({
          ...directTqCols,
          raw_metadata: meta,
        })
        .eq("tq_id", row.tq_id);
    }
  } catch (err: any) {
    console.warn("[questionMutationAuditServer] textbook_question 동기화 경고:", err?.message || err);
  }
}

export async function executeAuditedQuestionUpdate(params: {
  actor: QuestionMutationActor;
  questionId: string;
  updateData: Record<string, any>;
  textbookUpdateData?: Record<string, any>;
  sourceScreen: string;
  sourceLabel: string;
  changeKind?: QuestionAuditChangeKind;
  actionLabel?: string;
  extraNote?: string;
}): Promise<{ ok: true; changedFields: string[] } | { ok: false; status: number; error: string }> {
  const { actor, questionId, updateData, textbookUpdateData } = params;
  const cleanId = String(questionId || "").trim();
  if (!cleanId) {
    return { ok: false, status: 400, error: "문항 ID가 없습니다." };
  }

  const { data: beforeRow, error: fetchErr } = await actor.db
    .from("question_db")
    .select("*")
    .eq("question_id", cleanId)
    .maybeSingle();

  if (fetchErr || !beforeRow) {
    return {
      ok: false,
      status: 404,
      error: fetchErr?.message || "수정할 문항을 DB에서 찾을 수 없습니다.",
    };
  }

  const { changedFields, oldValues, newValues } = computeQuestionFieldDiffs(beforeRow, updateData);

  const patchRes = await applyInPlaceQuestionDbPatch({
    db: actor.db,
    questionId: cleanId,
    beforeRow,
    updateData,
  });
  if (!patchRes.ok) {
    return { ok: false, status: 500, error: patchRes.error };
  }

  await syncTextbookQuestionAfterPatch({
    db: actor.db,
    questionId: cleanId,
    updateData,
    textbookUpdateData,
  });

  if (!actor.isStrictSuperAdmin && changedFields.length > 0) {
    const inferredKind: QuestionAuditChangeKind =
      params.changeKind ||
      (changedFields.length === 1 && changedFields[0] === "taxonomy_id"
        ? "TAXONOMY_EDIT"
        : changedFields.every((f) => f.includes("image"))
          ? "IMAGE_EDIT"
          : "QUESTION_EDIT");

    const inferredLabel =
      params.actionLabel ||
      (inferredKind === "TAXONOMY_EDIT"
        ? "분류체계 변경"
        : inferredKind === "IMAGE_EDIT"
          ? "문항 이미지 수정"
          : "문항 내용 수정");

    const mergedRowForSnap = { ...beforeRow, ...updateData };
    await insertDetailedAuditLog({
      actor,
      questionId: cleanId,
      changeKind: inferredKind,
      actionLabel: inferredLabel,
      sourceScreen: params.sourceScreen,
      sourceLabel: params.sourceLabel,
      changedFields,
      oldValues,
      newValues,
      questionSnapshot: buildQuestionSnapshotMeta(mergedRowForSnap),
      extraNote: params.extraNote,
    });
  }

  return { ok: true, changedFields };
}
