// src/app/api/recent-questions/route.ts
// 새로 생성한(AI 쌍둥이·유사 / 수동 잘라 넣기) 또는 새로 추가·복제한 문항들을 최신순으로 조회하고,
// 각 문항의 원본 출처 문항(텍스트 + 이미지)을 자동 매칭·하이드레이션하여 함께 반환하는 전용 API

import { ACADEMY_BANK_BOOK_NAME, isAcademyBankBookName } from "@/lib/academyBank";
import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { authenticateQuestionActor } from "@/lib/questionMutationAuditServer";
import {
  isConfidentialExamText,
  isConfidentialQuestionObj,
} from "@/lib/confidentialExamGuard";
import {
  isDraftEditionBookName,
  isDraftEditionQuestionRow,
} from "@/lib/questionLatestVersionFilter";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export type RecentQuestionCategory =
  | "AI_TWIN"
  | "AI_SIMILAR"
  | "MANUAL_CROP"
  | "MANUAL_ADD"
  | "CLONE";

const QUESTION_SELECT_COLS_BASE =
  "question_id, parent_question_id, origin_question_id, book_name, source_book_name, pdf_source, final_printed_page, detected_page_num, question_number, sub_num, question, question_2, options, answer, explanation, solution, step_1_concept, step_2_approach, step_3_process, step_4_conclusion, image_url, image_2_url, answer_image_url, answer_image_2_url, image_box, image_2_box, answer_image_box, difficulty, taxonomy_id, taxonomy_name, derivation_type, raw_source_tags, is_human_verified, created_at, updated_at, is_hidden";

const QUESTION_SELECT_COLS_WITH_SOURCE = `source_question_id, ${QUESTION_SELECT_COLS_BASE}`;

let cachedHasSourceQuestionIdCol: boolean | null = null;
let cachedSourceColCheckedAt = 0;

async function detectHasSourceQuestionIdCol(db: SupabaseClient): Promise<boolean> {
  if (cachedHasSourceQuestionIdCol === true) return true;
  if (
    cachedHasSourceQuestionIdCol === false &&
    Date.now() - cachedSourceColCheckedAt < 60_000
  ) {
    return false;
  }
  const { error } = await db
    .from("question_db")
    .select("source_question_id")
    .limit(1);
  cachedSourceColCheckedAt = Date.now();
  cachedHasSourceQuestionIdCol = !error;
  return cachedHasSourceQuestionIdCol;
}

const TWIN_QNUM_SUFFIX_RE = /-(?:TWIN|SIMILAR|T|S)\d+$/i;
const COMPANION_TWIN_BOOK_SUFFIX_RE = /\s*(?:쌍둥이|유사|TWIN|SIMILAR)\s*$/i;
const LEGACY_SOURCE_TAG_STRING_RE =
  /^\s*(?:\[(쌍둥이|유사|TWIN|SIMILAR)\]\s*)?(.+?),\s*(?:p\.?\s*)?(\d+)\s*p?\s*,\s*([^\s,]+)\s*$/i;

function parseJsonObject(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return { ...(raw as Record<string, any>) };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "null" || trimmed === "undefined") return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ...parsed };
      }
    } catch {}
  }
  return {};
}

interface SourceRefHint {
  questionId: string | null;
  bookName: string | null;
  page: number | null;
  questionNumber: string | null;
  twinKind: "쌍둥이" | "유사" | null;
  fromLegacyStringTag: boolean;
}

function extractLegacyStringSourceHint(rawSourceTags: unknown): {
  bookName: string;
  page: number;
  questionNumber: string;
  kind: "쌍둥이" | "유사" | null;
} | null {
  if (!rawSourceTags) return null;
  let parsed: any = rawSourceTags;
  if (typeof rawSourceTags === "string") {
    const trimmed = rawSourceTags.trim();
    if (!trimmed || trimmed === "null") return null;
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = trimmed;
      }
    }
  }

  const candidates: string[] = [];
  if (typeof parsed === "string") {
    candidates.push(parsed);
  } else if (Array.isArray(parsed)) {
    for (const it of parsed) {
      if (typeof it === "string" && it.trim()) candidates.push(it.trim());
    }
  } else if (parsed && typeof parsed === "object") {
    if (typeof parsed.legacy_tag === "string" && parsed.legacy_tag.trim()) {
      candidates.push(parsed.legacy_tag.trim());
    }
    if (Array.isArray(parsed.similar_tags)) {
      for (const it of parsed.similar_tags) {
        if (typeof it === "string" && it.trim()) candidates.push(it.trim());
      }
    }
  }

  for (const s of candidates) {
    const m = s.match(LEGACY_SOURCE_TAG_STRING_RE);
    if (!m) continue;
    const rawKind = String(m[1] || "").trim().toUpperCase();
    const kind: "쌍둥이" | "유사" | null =
      rawKind === "쌍둥이" || rawKind === "TWIN"
        ? "쌍둥이"
        : rawKind === "유사" || rawKind === "SIMILAR"
        ? "유사"
        : null;
    const bookName = String(m[2] || "").normalize("NFC").trim();
    const page = parseInt(String(m[3] || "0"), 10) || 0;
    const questionNumber = String(m[4] || "").replace(/번$/g, "").trim();
    if (bookName) {
      return { bookName, page, questionNumber, kind };
    }
  }
  return null;
}

function parsePageNum(p1: unknown, p2?: unknown): number | null {
  const n1 = parseInt(String(p1 ?? "").replace(/\D/g, ""), 10);
  if (Number.isFinite(n1) && n1 > 0 && n1 !== 999) return n1;
  const n2 = parseInt(String(p2 ?? "").replace(/\D/g, ""), 10);
  if (Number.isFinite(n2) && n2 > 0 && n2 !== 999) return n2;
  return null;
}

function stripTwinSuffix(qnum: unknown): string {
  return String(qnum ?? "")
    .trim()
    .replace(TWIN_QNUM_SUFFIX_RE, "")
    .replace(/번$/g, "")
    .replace(/-0$/, "")
    .trim();
}

function isHiddenVal(v: unknown): boolean {
  return v === true || v === "true" || v === "Y" || v === 1;
}

function hasManualCropFilename(row: any): boolean {
  const u1 = String(row?.image_url || "");
  const u2 = String(row?.image_2_url || "");
  return /(?:^|\/)(?:twin_)?crop_\d+/i.test(u1) || /(?:^|\/)(?:twin_)?crop_\d+/i.test(u2);
}

function resolveSourceHint(row: any): SourceRefHint {
  const tags = parseJsonObject(row?.raw_source_tags);
  const gf =
    tags.generated_from && typeof tags.generated_from === "object"
      ? tags.generated_from
      : null;

  const legacy = extractLegacyStringSourceHint(row?.raw_source_tags);

  const directUuid = String(
    row?.source_question_id ||
      gf?.question_id ||
      row?.parent_question_id ||
      row?.origin_question_id ||
      ""
  )
    .trim()
    .replace(/_added_\d+$/i, "");
  const validUuid =
    directUuid && directUuid.toLowerCase() !== "null" && directUuid.length >= 8
      ? directUuid
      : null;

  const rawTwinType = String(
    tags.twin_type || row?.derivation_type || ""
  )
    .trim()
    .toUpperCase();
  const bookRaw = String(row?.book_name || row?.source_book_name || "")
    .normalize("NFC")
    .trim();
  const qnumRaw = String(row?.question_number || "").trim();

  let twinKind: "쌍둥이" | "유사" | null = null;
  if (
    rawTwinType === "유사" ||
    rawTwinType === "SIMILAR" ||
    /유사|SIMILAR/i.test(bookRaw) ||
    /-?(?:SIMILAR|S)\d+$/i.test(qnumRaw)
  ) {
    twinKind = "유사";
  } else if (
    rawTwinType === "쌍둥이" ||
    rawTwinType === "TWIN" ||
    /쌍둥이|TWIN/i.test(bookRaw) ||
    /-?(?:TWIN|T)\d+$/i.test(qnumRaw)
  ) {
    twinKind = "쌍둥이";
  } else if (legacy?.kind) {
    twinKind = legacy.kind;
  }

  let hintBook: string | null = null;
  if (gf?.book_name && String(gf.book_name).trim()) {
    hintBook = String(gf.book_name).normalize("NFC").trim();
  } else if (legacy?.bookName) {
    hintBook = legacy.bookName;
  } else if (COMPANION_TWIN_BOOK_SUFFIX_RE.test(bookRaw)) {
    hintBook = bookRaw.replace(COMPANION_TWIN_BOOK_SUFFIX_RE, "").trim() || null;
  }

  const hintPage =
    parsePageNum(gf?.page) ??
    (legacy?.page && legacy.page > 0 ? legacy.page : null) ??
    (hintBook ? parsePageNum(row?.final_printed_page, row?.detected_page_num) : null);

  const hintQNum =
    stripTwinSuffix(gf?.question_number) ||
    (legacy?.questionNumber ? stripTwinSuffix(legacy.questionNumber) : "") ||
    (hintBook ? stripTwinSuffix(qnumRaw) : "") ||
    null;

  return {
    questionId: validUuid,
    bookName: hintBook,
    page: hintPage,
    questionNumber: hintQNum,
    twinKind,
    fromLegacyStringTag: Boolean(legacy && !gf),
  };
}

function classifyRecentQuestion(
  row: any,
  hint: SourceRefHint,
  auditKindMap: Map<string, string>
): {
  category: RecentQuestionCategory;
  badgeLabel: string;
} | null {
  const qid = String(row?.question_id || "").trim();
  const tags = parseJsonObject(row?.raw_source_tags);
  const genBy = String(tags.generated_by || tags.origin_method || "")
    .trim()
    .toUpperCase();
  const deriv = String(row?.derivation_type || "").trim().toUpperCase();
  const auditKind = auditKindMap.get(qid) || "";
  const bookName = String(row?.book_name || row?.source_book_name || "")
    .normalize("NFC")
    .trim();
  const qnum = String(row?.question_number || "").trim().toUpperCase();

  // 1) 복제 문항
  if (
    deriv === "복제" ||
    genBy === "CLONE" ||
    auditKind === "QUESTION_CLONE"
  ) {
    return { category: "CLONE", badgeLabel: "📋 타 교재 복제" };
  }

  // 2) 새 문항 직접 추가
  if (
    genBy === "MANUAL_ADD" ||
    auditKind === "QUESTION_CREATE" ||
    (!deriv && !hint.questionId && !hint.fromLegacyStringTag && qnum === "NEW")
  ) {
    return { category: "MANUAL_ADD", badgeLabel: "➕ 새 문항 직접 추가" };
  }

  // 3) 직접 잘라 넣은 쌍둥이·유사 문항
  if (
    genBy === "MANUAL_CROP" ||
    genBy === "HUMAN_CROP" ||
    genBy === "MANUAL" ||
    genBy === "HUMAN" ||
    hint.fromLegacyStringTag ||
    ((deriv || bookName === "문제은행 (파생)" || isAcademyBankBookName(bookName)) && hasManualCropFilename(row))
  ) {
    const suffix = hint.twinKind ? ` (${hint.twinKind})` : "";
    return {
      category: "MANUAL_CROP",
      badgeLabel: `✂️ 직접 잘라 넣음${suffix}`,
    };
  }

  // 4) AI 생성 쌍둥이·유사 문항
  const isAiDerived =
    genBy === "AI" ||
    deriv === "DERIVED" ||
    deriv === "TWIN" ||
    deriv === "쌍둥이" ||
    deriv === "SIMILAR" ||
    deriv === "유사" ||
    Boolean(row?.parent_question_id) ||
    COMPANION_TWIN_BOOK_SUFFIX_RE.test(bookName) ||
    auditKind === "TWIN_CREATE";

  if (isAiDerived) {
    if (hint.twinKind === "유사") {
      return { category: "AI_SIMILAR", badgeLabel: "🤖 AI 유사 생성" };
    }
    return { category: "AI_TWIN", badgeLabel: "🤖 AI 쌍둥이 생성" };
  }

  return null;
}

async function hydrateImagesOnServer(
  db: SupabaseClient,
  rows: any[]
): Promise<void> {
  if (!Array.isArray(rows) || rows.length === 0) return;

  const hasValidImg = (val: unknown): boolean => {
    if (!val) return false;
    const s = String(val).trim();
    return s !== "" && s !== "null" && s !== "undefined" && s !== "[]";
  };

  const missingIds: string[] = [];
  const rowById = new Map<string, any>();
  for (const r of rows) {
    const qid = String(r?.question_id || "").trim();
    if (!qid) continue;
    rowById.set(qid, r);
    if (!hasValidImg(r.image_url) && !hasValidImg(r.image_2_url)) {
      missingIds.push(qid);
    }
  }

  if (missingIds.length === 0) return;

  for (let i = 0; i < missingIds.length; i += 100) {
    const chunk = missingIds.slice(i, i + 100);
    const [{ data: qMetaRows }, { data: tqRows }] = await Promise.all([
      db
        .from("question_db")
        .select("question_id, raw_metadata")
        .in("question_id", chunk),
      db
        .from("textbook_question")
        .select("question_id, raw_metadata")
        .in("question_id", chunk),
    ]);

    const applyMeta = (qid: string, rawMeta: unknown) => {
      const target = rowById.get(qid);
      if (!target || !rawMeta) return;
      const meta = parseJsonObject(rawMeta);
      if (meta.image_deleted !== true && !hasValidImg(target.image_url)) {
        const cand = meta.image_url || meta.imageUrl || meta.crop_image_url;
        if (hasValidImg(cand)) target.image_url = String(cand).trim();
      }
      if (meta.image_2_deleted !== true && !hasValidImg(target.image_2_url)) {
        const cand2 = meta.image_2_url || meta.image2Url;
        if (hasValidImg(cand2)) target.image_2_url = String(cand2).trim();
      }
    };

    for (const r of qMetaRows || []) {
      applyMeta(String(r.question_id || "").trim(), r.raw_metadata);
    }
    for (const r of tqRows || []) {
      applyMeta(String(r.question_id || "").trim(), r.raw_metadata);
    }
  }
}

function serializeQuestionCard(row: any) {
  if (!row) return null;
  return {
    question_id: String(row.question_id),
    book_name: row.book_name || row.source_book_name || "미지정 교재",
    source_book_name: row.source_book_name || row.book_name || null,
    page:
      row.final_printed_page ??
      (row.detected_page_num && Number(row.detected_page_num) > 0
        ? row.detected_page_num
        : null),
    question_number: row.question_number || "",
    sub_num: row.sub_num ?? null,
    question: row.question || "",
    question_2: row.question_2 || "",
    options: row.options || null,
    answer: row.answer || "",
    explanation: row.explanation || row.solution || "",
    step_1_concept: row.step_1_concept || "",
    step_2_approach: row.step_2_approach || "",
    step_3_process: row.step_3_process || "",
    step_4_conclusion: row.step_4_conclusion || "",
    image_url: row.image_url || null,
    image_2_url: row.image_2_url || null,
    answer_image_url: row.answer_image_url || null,
    answer_image_2_url: row.answer_image_2_url || null,
    image_box: row.image_box || null,
    image_2_box: row.image_2_box || null,
    answer_image_box: row.answer_image_box || null,
    difficulty: row.difficulty || null,
    taxonomy_id: row.taxonomy_id || null,
    taxonomy_name: row.taxonomy_name || null,
    is_human_verified: Boolean(row.is_human_verified),
    created_at: row.created_at || null,
  };
}

export async function GET(req: NextRequest) {
  try {
    const authRes = await authenticateQuestionActor(req);
    if (!authRes.ok) {
      return NextResponse.json(
        { success: false, error: authRes.error },
        { status: authRes.status }
      );
    }

    const { actor, perms } = authRes;
    const canView =
      actor.isStrictSuperAdmin ||
      actor.roleUpper === "GUEST" ||
      perms.accessRecentQuestions ||
      perms.accessTwinReview ||
      perms.accessEditor;

    if (!canView) {
      return NextResponse.json(
        {
          success: false,
          error:
            "⛔ 신규 생성·추가 문항 페이지 접근 권한이 없습니다. 권한 관리 페이지에서 허용해 주세요.",
        },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(req.url);
    const filterGroup = String(searchParams.get("group") || "ALL")
      .trim()
      .toUpperCase(); // ALL | AI | CROP | ADDED
    const period = String(searchParams.get("period") || "ALL")
      .trim()
      .toUpperCase(); // ALL | TODAY | 7D | 30D
    const bookFilter = String(searchParams.get("book") || "ALL")
      .normalize("NFC")
      .trim();
    const search = String(searchParams.get("q") || "")
      .normalize("NFC")
      .trim()
      .toLowerCase();
    const offset = Math.max(
      0,
      parseInt(String(searchParams.get("offset") || "0"), 10) || 0
    );
    const limit = Math.min(
      100,
      Math.max(10, parseInt(String(searchParams.get("limit") || "40"), 10) || 40)
    );

    const db = actor.db;

    // 1) 감사 로그에서 수동 추가/복제/쌍둥이 생성 이력 최근 400건 보조 조회
    const auditKindMap = new Map<string, string>();
    const auditQuestionIds: string[] = [];
    try {
      const { data: auditRows } = await db
        .from("question_revision_log")
        .select("question_id, change_type, new_values, changed_at")
        .order("log_id", { ascending: false })
        .limit(400);

      for (const a of auditRows || []) {
        const qid = String(a?.question_id || "").trim();
        if (!qid || qid === "*") continue;
        const nv = parseJsonObject(a?.new_values);
        const meta = parseJsonObject(nv._meta);
        const ck = String(
          meta.change_kind || a?.change_type || ""
        )
          .trim()
          .toUpperCase();
        if (
          ck === "QUESTION_CREATE" ||
          ck === "QUESTION_CLONE" ||
          ck === "TWIN_CREATE"
        ) {
          if (!auditKindMap.has(qid)) {
            auditKindMap.set(qid, ck);
            auditQuestionIds.push(qid);
          }
        }
      }
    } catch {
      // 감사 로그 미존재 시에도 question_db 자체 메타만으로 정상 동작
    }

    const hasSourceCol = await detectHasSourceQuestionIdCol(db);
    const selectCols: string = hasSourceCol
      ? QUESTION_SELECT_COLS_WITH_SOURCE
      : QUESTION_SELECT_COLS_BASE;

    // 2) 신규 생성·추가 후보 문항들을 병렬로 빠르게 수집 (최신 생성순 nullslast)
    const [
      derivedRes,
      derivedBankRes,
      newNumRes,
      taggedRes,
      sourceLinkedRes,
      auditDbRes,
    ] = await Promise.all([
      db
        .from("question_db")
        .select<string, any>(selectCols)
        .or("derivation_type.not.is.null,parent_question_id.not.is.null")
        .order("created_at", { ascending: false, nullsFirst: false })
        .limit(800),
      db
        .from("question_db")
        .select<string, any>(selectCols)
        .in("book_name", ["문제은행 (파생)", ACADEMY_BANK_BOOK_NAME])
        .order("created_at", { ascending: false, nullsFirst: false })
        .limit(500),
      db
        .from("question_db")
        .select<string, any>(selectCols)
        .eq("question_number", "NEW")
        .order("created_at", { ascending: false, nullsFirst: false })
        .limit(200),
      db
        .from("question_db")
        .select<string, any>(selectCols)
        .not("raw_source_tags", "is", null)
        .order("created_at", { ascending: false, nullsFirst: false })
        .limit(600),
      hasSourceCol
        ? db
            .from("question_db")
            .select<string, any>(selectCols)
            .not("source_question_id", "is", null)
            .order("created_at", { ascending: false, nullsFirst: false })
            .limit(600)
        : Promise.resolve({ data: [] as any[] }),
      auditQuestionIds.length > 0
        ? db
            .from("question_db")
            .select<string, any>(selectCols)
            .in("question_id", auditQuestionIds.slice(0, 150))
        : Promise.resolve({ data: [] as any[] }),
    ]);

    const mergedById = new Map<string, any>();
    for (const list of [
      derivedRes.data,
      derivedBankRes.data,
      newNumRes.data,
      taggedRes.data,
      sourceLinkedRes.data,
      auditDbRes.data,
    ]) {
      for (const row of list || []) {
        const qid = String(row?.question_id || "").trim();
        if (!qid || mergedById.has(qid)) continue;
        if (isHiddenVal(row.is_hidden)) continue;
        if (isConfidentialQuestionObj(row)) continue;
        if (isDraftEditionQuestionRow(row)) continue;
        const b1 = String(row.book_name || "").trim();
        const b2 = String(row.source_book_name || "").trim();
        if (
          isConfidentialExamText(b1) ||
          isConfidentialExamText(b2) ||
          isDraftEditionBookName(b1) ||
          isDraftEditionBookName(b2)
        ) {
          continue;
        }
        mergedById.set(qid, row);
      }
    }

    // 3) 분류 판정 및 최신순 정렬
    interface ClassifiedEntry {
      row: any;
      hint: SourceRefHint;
      category: RecentQuestionCategory;
      badgeLabel: string;
      createdMs: number;
    }

    const allEntries: ClassifiedEntry[] = [];
    for (const row of mergedById.values()) {
      const hint = resolveSourceHint(row);
      const cls = classifyRecentQuestion(row, hint, auditKindMap);
      if (!cls) continue;
      const rawTs = row.created_at || row.updated_at || null;
      const ts = rawTs ? new Date(rawTs).getTime() : 0;
      allEntries.push({
        row,
        hint,
        category: cls.category,
        badgeLabel: cls.badgeLabel,
        createdMs: Number.isFinite(ts) ? ts : 0,
      });
    }

    allEntries.sort((a, b) => b.createdMs - a.createdMs);

    // 기간 필터 기준 시각 계산 (KST 오늘 자정 기준 포함)
    const nowMs = Date.now();
    const kstNow = new Date(nowMs + 9 * 60 * 60 * 1000);
    const kstMidnightUtcMs =
      Date.UTC(
        kstNow.getUTCFullYear(),
        kstNow.getUTCMonth(),
        kstNow.getUTCDate()
      ) -
      9 * 60 * 60 * 1000;

    let minTimestamp = 0;
    if (period === "TODAY") {
      minTimestamp = kstMidnightUtcMs;
    } else if (period === "7D") {
      minTimestamp = nowMs - 7 * 24 * 60 * 60 * 1000;
    } else if (period === "30D") {
      minTimestamp = nowMs - 30 * 24 * 60 * 60 * 1000;
    }

    // 필터용 교재 목록 & 상단 탭별 카운트 집계 (기간 필터 반영)
    const counts = {
      ALL: 0,
      AI: 0,
      CROP: 0,
      ADDED: 0,
    };
    const bookSet = new Set<string>();

    const periodFiltered = allEntries.filter((e) => {
      if (minTimestamp > 0 && e.createdMs < minTimestamp) return false;
      const targetBook = String(
        e.row.book_name || e.row.source_book_name || ""
      )
        .normalize("NFC")
        .trim();
      if (targetBook) bookSet.add(targetBook);
      if (e.hint.bookName) bookSet.add(e.hint.bookName);

      counts.ALL++;
      if (e.category === "AI_TWIN" || e.category === "AI_SIMILAR") counts.AI++;
      else if (e.category === "MANUAL_CROP") counts.CROP++;
      else counts.ADDED++;
      return true;
    });

    const fullyFiltered = periodFiltered.filter((e) => {
      if (filterGroup === "AI") {
        if (e.category !== "AI_TWIN" && e.category !== "AI_SIMILAR") return false;
      } else if (filterGroup === "CROP") {
        if (e.category !== "MANUAL_CROP") return false;
      } else if (filterGroup === "ADDED") {
        if (e.category !== "MANUAL_ADD" && e.category !== "CLONE") return false;
      }

      if (bookFilter && bookFilter !== "ALL") {
        const b1 = String(e.row.book_name || "").normalize("NFC").trim();
        const b2 = String(e.row.source_book_name || "").normalize("NFC").trim();
        const hb = String(e.hint.bookName || "").normalize("NFC").trim();
        if (b1 !== bookFilter && b2 !== bookFilter && hb !== bookFilter) {
          return false;
        }
      }

      if (search) {
        const hay = [
          e.row.book_name,
          e.row.source_book_name,
          e.hint.bookName,
          e.row.question_number,
          e.hint.questionNumber,
          e.row.question,
          e.row.question_2,
          e.row.answer,
          e.row.taxonomy_id,
          e.row.taxonomy_name,
          e.badgeLabel,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!hay.includes(search)) return false;
      }

      return true;
    });

    const totalMatched = fullyFiltered.length;
    const pageSlice = fullyFiltered.slice(offset, offset + limit);

    // 4) 현재 페이지 문항들의 원본 출처 문항(텍스트 + 이미지) 일괄 조회
    const neededSourceUuids = new Set<string>();
    const neededFallbackBooks = new Set<string>();

    for (const item of pageSlice) {
      if (item.hint.questionId) {
        neededSourceUuids.add(item.hint.questionId);
      } else if (item.hint.bookName && !isConfidentialExamText(item.hint.bookName)) {
        neededFallbackBooks.add(item.hint.bookName);
      }
    }

    const sourceByUuid = new Map<string, any>();
    if (neededSourceUuids.size > 0) {
      const uuidArr = Array.from(neededSourceUuids);
      for (let i = 0; i < uuidArr.length; i += 100) {
        const chunk = uuidArr.slice(i, i + 100);
        const { data: srcRows } = await db
          .from("question_db")
          .select<string, any>(selectCols)
          .in("question_id", chunk);
        for (const sr of srcRows || []) {
          if (!sr || isConfidentialQuestionObj(sr)) continue;
          sourceByUuid.set(String(sr.question_id).trim(), sr);
        }
      }
    }

    // UUID가 없거나 삭제된 문항에 대해 (원본 교재명 + 쪽수 + 문항번호) 폴백 매칭
    for (const item of pageSlice) {
      if (
        item.hint.questionId &&
        !sourceByUuid.has(item.hint.questionId) &&
        item.hint.bookName &&
        !isConfidentialExamText(item.hint.bookName)
      ) {
        neededFallbackBooks.add(item.hint.bookName);
      }
    }

    const fallbackPoolByBook = new Map<string, any[]>();
    if (neededFallbackBooks.size > 0) {
      const booksArr = Array.from(neededFallbackBooks).slice(0, 25);
      const [{ data: byBookName }, { data: bySourceBookName }] =
        await Promise.all([
          db
            .from("question_db")
            .select<string, any>(selectCols)
            .in("book_name", booksArr)
            .limit(3000),
          db
            .from("question_db")
            .select<string, any>(selectCols)
            .in("source_book_name", booksArr)
            .limit(3000),
        ]);

      const seenSrc = new Set<string>();
      for (const sr of [...(byBookName || []), ...(bySourceBookName || [])]) {
        if (!sr || isHiddenVal(sr.is_hidden) || isConfidentialQuestionObj(sr)) {
          continue;
        }
        const sid = String(sr.question_id || "").trim();
        if (!sid || seenSrc.has(sid)) continue;
        // 파생 문항 자신이 원본으로 잘못 매칭되는 것 방지
        const sDeriv = String(sr.derivation_type || "").trim();
        if (sDeriv && sDeriv !== "일반") continue;
        seenSrc.add(sid);

        for (const bk of [sr.book_name, sr.source_book_name]) {
          const cleanBk = String(bk || "").normalize("NFC").trim();
          if (!cleanBk || !neededFallbackBooks.has(cleanBk)) continue;
          const arr = fallbackPoolByBook.get(cleanBk) || [];
          arr.push(sr);
          fallbackPoolByBook.set(cleanBk, arr);
        }
      }
    }

    const resolvedSourceForEntry = new Map<string, any>();
    for (const item of pageSlice) {
      const qid = String(item.row.question_id);
      let matchedSrc: any = null;
      if (item.hint.questionId && sourceByUuid.has(item.hint.questionId)) {
        matchedSrc = sourceByUuid.get(item.hint.questionId);
      } else if (item.hint.bookName) {
        const candidates = fallbackPoolByBook.get(item.hint.bookName) || [];
        const targetQNum = stripTwinSuffix(item.hint.questionNumber || "");
        const targetPage = item.hint.page;
        if (candidates.length > 0 && targetQNum) {
          // 1차: 쪽수 + 번호 일치
          if (targetPage) {
            matchedSrc =
              candidates.find((c) => {
                const cp = parsePageNum(
                  c.final_printed_page,
                  c.detected_page_num
                );
                return (
                  cp === targetPage &&
                  stripTwinSuffix(c.question_number) === targetQNum
                );
              }) || null;
          }
          // 2차: 번호 일치
          if (!matchedSrc) {
            matchedSrc =
              candidates.find(
                (c) => stripTwinSuffix(c.question_number) === targetQNum
              ) || null;
          }
        }
      }
      if (matchedSrc && String(matchedSrc.question_id) !== qid) {
        resolvedSourceForEntry.set(qid, matchedSrc);
      }
    }

    // 5) 신규 문항 및 매칭된 원본 문항 모두 이미지 하이드레이션 수행
    const rowsToHydrate: any[] = [
      ...pageSlice.map((p) => p.row),
      ...Array.from(resolvedSourceForEntry.values()),
    ];
    await hydrateImagesOnServer(db, rowsToHydrate);

    const items = pageSlice.map((entry) => {
      const qid = String(entry.row.question_id);
      const srcRow = resolvedSourceForEntry.get(qid) || null;
      return {
        category: entry.category,
        badge_label: entry.badgeLabel,
        created_at: entry.row.created_at || entry.row.updated_at || null,
        source_hint: {
          question_id: entry.hint.questionId,
          book_name:
            srcRow?.book_name ||
            srcRow?.source_book_name ||
            entry.hint.bookName ||
            null,
          page:
            (srcRow
              ? parsePageNum(
                  srcRow.final_printed_page,
                  srcRow.detected_page_num
                )
              : null) ?? entry.hint.page,
          question_number:
            srcRow?.question_number || entry.hint.questionNumber || null,
        },
        new_question: serializeQuestionCard(entry.row),
        source_question: serializeQuestionCard(srcRow),
      };
    });

    const sortedBooks = Array.from(bookSet).sort((a, b) =>
      a.localeCompare(b, "ko", { numeric: true })
    );

    return NextResponse.json({
      success: true,
      counts,
      books: sortedBooks,
      totalMatched,
      offset,
      limit,
      hasMore: offset + items.length < totalMatched,
      items,
    });
  } catch (err: any) {
    console.error("[GET /api/recent-questions] error:", err);
    return NextResponse.json(
      {
        success: false,
        error: err?.message || "신규 생성·추가 문항 조회 중 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}
