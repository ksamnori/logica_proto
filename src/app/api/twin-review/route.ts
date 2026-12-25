// src/app/api/twin-review/route.ts
// 쌍둥이·유사 문제 확인 및 3단계 사람 검수 전용 API
// - 과거 매핑 툴(/mapper 등)이나 분류 코드(depth8/depth6)로 기존 교재 문항을 '강제 매칭'한 문항은 철저히 배제하고,
//   실제로 좌측 교재 문항을 출처로 하여 (1) 직접 문제를 잘라 넣었거나(PDF 추출·크롭 적재 / 수동 크롭 추가),
//   (2) AI가 생성한 쌍둥이·유사 문항만 정밀하게 분류·매칭하여 반환합니다.
// - 3단계 사람 검수(1차/2차/3차): DB에 is_human_verified=true 인 문항은 기본 '1차 통과(검수자: 시스템)'로 해석하며,
//   1·2·3차 검수 시 로그인한 교직원의 실명과 일시를 기록합니다.

import { ACADEMY_BANK_BOOK_NAME, isAcademyBankBookName } from "@/lib/academyBank";
import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  authenticateQuestionActor,
  buildQuestionSnapshotMeta,
  executeAuditedQuestionUpdate,
  insertDetailedAuditLog,
} from "@/lib/questionMutationAuditServer";
import {
  isConfidentialExamText,
  isConfidentialQuestionObj,
} from "@/lib/confidentialExamGuard";
import {
  fetchSupersededLineageInfo,
  filterLatestQuestionsForBook,
  isDraftEditionBookName,
  isDraftEditionQuestionRow,
  isOldEditionRowForTarget,
  type SupersededLineageInfo,
} from "@/lib/questionLatestVersionFilter";
import {
  generateUUID,
  sortQuestionsList,
} from "@/app/(dashboard)/taxonomy-editor/taxonomyUtils";

export interface TwinStageRecord {
  verified: boolean;
  verifier: string;
  verified_at: string | null;
  is_system?: boolean;
}

export interface TwinVerificationState {
  current_stage: 0 | 1 | 2 | 3;
  stage1: TwinStageRecord | null;
  stage2: TwinStageRecord | null;
  stage3: TwinStageRecord | null;
}

export type TwinKindLabel = "쌍둥이" | "유사" | "파생";

/**
 * 파생 문항 제작 방식 구분
 * - AI: Gemini 등 AI 유사/쌍둥이 생성기로 생성된 문항
 * - MANUAL_CROP: 외부 유사/오답 PDF에서 직접 잘라 넣어 출처 태그를 달았거나, 사람이 직접 이미지를 크롭해 추가한 문항
 */
export type TwinOriginMethod = "AI" | "MANUAL_CROP";

const TWIN_QNUM_SUFFIX_RE = /-(?:TWIN|SIMILAR|T|S)\d+$/i;
const COMPANION_TWIN_BOOK_SUFFIX_RE = /(?:쌍둥이|유사|TWIN|SIMILAR)\s*$/i;
// 예: "[쌍둥이] 블랙라벨 - 중등수학1(상), 74p, 1" 또는 "[유사] 블랙라벨 - 중등수학1(상), 47p, 16"
const LEGACY_SOURCE_TAG_STRING_RE =
  /^\s*(?:\[(쌍둥이|유사|TWIN|SIMILAR)\]\s*)?(.+?),\s*(?:p\.?\s*)?(\d+)\s*p?\s*,\s*([^\s,]+)\s*$/i;

interface ParsedLegacySourceTag {
  kind: TwinKindLabel | null;
  bookName: string;
  page: number;
  questionNumber: string;
}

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

/**
 * raw_source_tags 가 배열(["[유사] 교재명, 73p, 14"])이거나 객체({ legacy_tag, similar_tags })인 경우 모두에서
 * 원본 출처 태그 문자열들을 추출하여 파싱합니다.
 */
function extractLegacySourceTags(rawSourceTags: unknown): ParsedLegacySourceTag[] {
  if (!rawSourceTags) return [];
  let parsed: any = rawSourceTags;
  if (typeof rawSourceTags === "string") {
    const trimmed = rawSourceTags.trim();
    if (!trimmed || trimmed === "null") return [];
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = trimmed;
      }
    }
  }

  const rawStrings: string[] = [];
  if (typeof parsed === "string") {
    rawStrings.push(parsed);
  } else if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (typeof item === "string" && item.trim()) rawStrings.push(item.trim());
    }
  } else if (parsed && typeof parsed === "object") {
    if (typeof parsed.legacy_tag === "string" && parsed.legacy_tag.trim()) {
      rawStrings.push(parsed.legacy_tag.trim());
    }
    if (Array.isArray(parsed.similar_tags)) {
      for (const s of parsed.similar_tags) {
        if (typeof s === "string" && s.trim()) rawStrings.push(s.trim());
      }
    } else if (typeof parsed.similar_tags === "string" && parsed.similar_tags.trim()) {
      rawStrings.push(parsed.similar_tags.trim());
    }
  }

  const out: ParsedLegacySourceTag[] = [];
  for (const str of rawStrings) {
    const m = str.match(LEGACY_SOURCE_TAG_STRING_RE);
    if (!m) continue;
    const rawKind = String(m[1] || "").trim().toUpperCase();
    const kind: TwinKindLabel | null =
      rawKind === "쌍둥이" || rawKind === "TWIN"
        ? "쌍둥이"
        : rawKind === "유사" || rawKind === "SIMILAR"
          ? "유사"
          : null;
    const bookName = String(m[2] || "").normalize("NFC").trim();
    const page = parseInt(String(m[3] || "0"), 10) || 0;
    const questionNumber = String(m[4] || "").replace(/번$/g, "").trim();
    if (bookName) {
      out.push({ kind, bookName, page, questionNumber });
    }
  }
  return out;
}

/**
 * raw_source_tags 가 원래 배열이었더라도 기존 태그 데이터를 손실하지 않고 twin_verification 을 병합하기 위한 헬퍼
 */
function buildMergedRawSourceTagsForUpdate(
  existingRaw: unknown,
  patchFields: Record<string, any>
): Record<string, any> {
  if (Array.isArray(existingRaw)) {
    return {
      similar_tags: existingRaw,
      ...patchFields,
    };
  }
  if (typeof existingRaw === "string") {
    const trimmed = existingRaw.trim();
    if (trimmed.startsWith("[")) {
      try {
        const arr = JSON.parse(trimmed);
        if (Array.isArray(arr)) {
          return { similar_tags: arr, ...patchFields };
        }
      } catch {}
    }
  }
  return {
    ...parseJsonObject(existingRaw),
    ...patchFields,
  };
}

function normalizeStageRecord(raw: any): TwinStageRecord | null {
  if (!raw || typeof raw !== "object") return null;
  if (!raw.verified) return null;
  const verifier = String(raw.verifier || "").trim() || "시스템";
  const verifiedAt =
    typeof raw.verified_at === "string" && raw.verified_at.trim()
      ? raw.verified_at.trim()
      : null;
  const isSystem = Boolean(raw.is_system) || verifier === "시스템";
  return {
    verified: true,
    verifier,
    verified_at: verifiedAt,
    ...(isSystem ? { is_system: true } : {}),
  };
}

export function resolveVerificationFromRow(row: Record<string, any>): TwinVerificationState {
  const tags = parseJsonObject(row?.raw_source_tags);
  const tv = tags.twin_verification;

  if (tv && typeof tv === "object" && !Array.isArray(tv)) {
    const s1 = normalizeStageRecord(tv.stage1);
    const s2 = s1 ? normalizeStageRecord(tv.stage2) : null;
    const s3 = s1 && s2 ? normalizeStageRecord(tv.stage3) : null;
    const current_stage: 0 | 1 | 2 | 3 = s1 ? (s2 ? (s3 ? 3 : 2) : 1) : 0;
    return {
      current_stage,
      stage1: s1,
      stage2: s2,
      stage3: s3,
    };
  }

  // 기본 규칙: DB에 human_verified / is_human_verified 가 찍혀 있는 문항은 1차 검수 통과('시스템') 상태로 간주
  const baseVerified = Boolean(row?.is_human_verified || row?.human_verified);
  if (baseVerified) {
    return {
      current_stage: 1,
      stage1: {
        verified: true,
        verifier: "시스템",
        verified_at: null,
        is_system: true,
      },
      stage2: null,
      stage3: null,
    };
  }

  return {
    current_stage: 0,
    stage1: null,
    stage2: null,
    stage3: null,
  };
}

function isExcludedRow(row: any, lineageInfo?: SupersededLineageInfo): boolean {
  if (!row) return true;
  if (isConfidentialQuestionObj(row)) return true;
  if (isDraftEditionQuestionRow(row, lineageInfo)) return true;
  return false;
}

function stripTwinSuffixFromQNum(rawNum: unknown): string {
  return String(rawNum ?? "")
    .trim()
    .replace(TWIN_QNUM_SUFFIX_RE, "")
    .replace(/-0$/, "")
    .trim();
}

function parsePageInt(p1: unknown, p2?: unknown): number {
  const v1 = parseInt(String(p1 ?? "").replace(/\D/g, ""), 10);
  if (Number.isFinite(v1) && v1 > 0) return v1;
  const v2 = parseInt(String(p2 ?? "").replace(/\D/g, ""), 10);
  if (Number.isFinite(v2) && v2 > 0) return v2;
  return 0;
}

function parseQNumAndSub(
  rawQNum: unknown,
  rawSub: unknown
): { baseNum: string; sub: number } {
  const cleaned = stripTwinSuffixFromQNum(rawQNum);
  let sub = parseInt(String(rawSub ?? "0").replace(/\D/g, ""), 10) || 0;
  let baseNum = cleaned;
  const dashMatch = cleaned.match(/^(.+?)-(\d+)$/);
  if (dashMatch && sub === 0) {
    baseNum = dashMatch[1].trim();
    sub = parseInt(dashMatch[2], 10) || 0;
  }
  const parenMatch = baseNum.match(/^(.+?)\((\d+)\)$/);
  if (parenMatch && sub === 0) {
    baseNum = parenMatch[1].trim();
    sub = parseInt(parenMatch[2], 10) || 0;
  }
  return { baseNum, sub };
}

function hasManualCroppedImage(row: any): boolean {
  const img1 = String(row?.image_url || "");
  const img2 = String(row?.image_2_url || "");
  return /(?:^|\/)(?:twin_)?crop_\d+/i.test(img1) || /(?:^|\/)(?:twin_)?crop_\d+/i.test(img2);
}

/**
 * 파생 문항이 '직접 잘라 넣은 문항(MANUAL_CROP)'인지 'AI가 생성한 문항(AI)'인지 판별합니다.
 */
function classifyTwinOriginMethod(
  cand: any,
  matchedViaLegacyTag: boolean
): TwinOriginMethod {
  const tags = parseJsonObject(cand?.raw_source_tags);
  const genBy = String(tags.generated_by || tags.origin_method || "").trim().toUpperCase();
  if (genBy === "HUMAN_CROP" || genBy === "MANUAL_CROP" || genBy === "MANUAL" || genBy === "HUMAN") {
    return "MANUAL_CROP";
  }
  if (matchedViaLegacyTag) {
    // '문제은행 (파생)' 등에 외부 유사/오답 문제지 PDF에서 직접 문제를 잘라 넣고 출처 태그를 부여한 문항
    return "MANUAL_CROP";
  }
  if (hasManualCroppedImage(cand)) {
    return "MANUAL_CROP";
  }
  if (genBy === "AI") {
    return "AI";
  }
  return "AI";
}

async function hydrateImagesOnServer(db: SupabaseClient, rows: any[]): Promise<void> {
  if (!Array.isArray(rows) || rows.length === 0) return;

  const hasValidImg = (val: unknown): boolean => {
    if (!val) return false;
    const s = String(val).trim();
    return s !== "" && s !== "null" && s !== "undefined" && s !== "[]";
  };
  const hasNonEmptyBox = (val: unknown): boolean => {
    if (!val) return false;
    if (typeof val === "string") {
      const t = val.trim();
      return t !== "" && t !== "{}" && t !== "null";
    }
    if (typeof val === "object") return Object.keys(val as object).length > 0;
    return false;
  };

  const deletedSet = new Set<string>();
  for (const q of rows) {
    if (!q || hasValidImg(q.image_url)) continue;
    const meta = parseJsonObject(q.raw_metadata || q.raw_source_tags);
    if (meta.image_deleted) {
      if (q.question_id) deletedSet.add(String(q.question_id).trim());
      continue;
    }
    if (hasValidImg(meta.image_url) && hasNonEmptyBox(q.image_box)) {
      q.image_url = meta.image_url;
    }
    if (
      !hasValidImg(q.image_2_url) &&
      hasValidImg(meta.image_2_url) &&
      !meta.image_2_deleted &&
      hasNonEmptyBox(q.image_2_box)
    ) {
      q.image_2_url = meta.image_2_url;
    }
  }

  const stillMissing = rows.filter(
    (q) =>
      q &&
      q.question_id &&
      !hasValidImg(q.image_url) &&
      !deletedSet.has(String(q.question_id).trim()) &&
      hasNonEmptyBox(q.image_box)
  );
  if (stillMissing.length === 0) return;

  const missingIds = Array.from(
    new Set(stillMissing.map((q) => String(q.question_id).trim()).filter(Boolean))
  );

  for (let i = 0; i < missingIds.length; i += 120) {
    const chunk = missingIds.slice(i, i + 120);
    const { data: tqRows } = await db
      .from("textbook_question")
      .select("question_id, raw_metadata")
      .in("question_id", chunk);
    if (!Array.isArray(tqRows) || tqRows.length === 0) continue;

    const metaMap = new Map<string, Record<string, any>>();
    for (const r of tqRows) {
      if (!r?.question_id || !r?.raw_metadata) continue;
      const m = parseJsonObject(r.raw_metadata);
      if (m.image_deleted) continue;
      if (hasValidImg(m.image_url) || hasValidImg(m.image_2_url)) {
        metaMap.set(String(r.question_id).trim(), m);
      }
    }

    for (const q of stillMissing) {
      const m = metaMap.get(String(q.question_id).trim());
      if (!m) continue;
      if (!hasValidImg(q.image_url) && hasValidImg(m.image_url) && !m.image_deleted) {
        q.image_url = m.image_url;
      }
      if (!hasValidImg(q.image_2_url) && hasValidImg(m.image_2_url) && !m.image_2_deleted) {
        q.image_2_url = m.image_2_url;
      }
    }
  }
}

async function fetchPagedByEq(
  db: SupabaseClient,
  column: "book_name" | "source_book_name" | "derivation_type",
  value: string
): Promise<any[]> {
  const out: any[] = [];
  let from = 0;
  const step = 1000;
  while (true) {
    const { data, error } = await db
      .from("question_db")
      .select("*")
      .eq(column, value)
      .range(from, from + step - 1);
    if (error || !data || data.length === 0) break;
    out.push(...data);
    if (data.length < step) break;
    from += step;
  }
  return out;
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "fetch_book_twins");
    const userToken = body?.userToken || null;

    const authRes = await authenticateQuestionActor(req, userToken);
    if (!authRes.ok) {
      return NextResponse.json(
        { success: false, error: authRes.error },
        { status: authRes.status }
      );
    }

    const isGuest = authRes.actor.roleUpper === "GUEST";
    if (!authRes.perms.accessTwinReview && !isGuest) {
      return NextResponse.json(
        {
          success: false,
          error: "⛔ 쌍둥이/유사 문제 검수 페이지 접근 권한이 없습니다.",
        },
        { status: 403 }
      );
    }

    const canEdit =
      !isGuest &&
      (authRes.perms.edit || authRes.actor.allowedMenus.includes("/twin-review"));
    const canVerify = !isGuest && authRes.perms.accessTwinReview;

    // ------------------------------------------------------------------------
    // 신규 기능: 좌측 원본 문항 옆에 '직접 잘라 넣은 쌍둥이/유사 문항' 즉시 생성
    // ------------------------------------------------------------------------
    if (action === "create_manual_twin") {
      if (!canEdit) {
        return NextResponse.json(
          { success: false, error: "⛔ 쌍둥이/유사 문항 추가 권한이 없습니다." },
          { status: 403 }
        );
      }

      const sourceQuestionId = String(body?.sourceQuestionId || "").trim();
      const sourceBookName = String(body?.sourceBookName || "").normalize("NFC").trim();
      const twinKind: TwinKindLabel = body?.twinKind === "유사" ? "유사" : "쌍둥이";
      const questionText = String(body?.question || "").trim();
      const question2Text = String(body?.question_2 || "").trim() || null;
      const answerText = String(body?.answer || "").trim();
      const imageUrl = String(body?.image_url || "").trim() || null;
      const image2Url = String(body?.image_2_url || "").trim() || null;
      const imageBox = body?.image_box ?? null;
      const image2Box = body?.image_2_box ?? null;

      if (!sourceQuestionId) {
        return NextResponse.json(
          { success: false, error: "출처 원본 문항 ID가 필요합니다." },
          { status: 400 }
        );
      }
      if (!questionText && !imageUrl && !image2Url) {
        return NextResponse.json(
          { success: false, error: "문제 텍스트 또는 잘라낸 이미지를 1개 이상 입력해 주세요." },
          { status: 400 }
        );
      }

      const { data: srcRow, error: srcErr } = await authRes.actor.db
        .from("question_db")
        .select("*")
        .eq("question_id", sourceQuestionId)
        .maybeSingle();

      if (srcErr || !srcRow) {
        return NextResponse.json(
          { success: false, error: "출처 원본 문항을 DB에서 찾을 수 없습니다." },
          { status: 404 }
        );
      }

      const newQid = generateUUID();
      const nowIso = new Date().toISOString();
      const srcTags = parseJsonObject(srcRow.raw_source_tags);
      const rawFlattenedSource = String(
        srcRow.source_question_id || srcTags?.generated_from?.question_id || sourceQuestionId
      )
        .trim()
        .replace(/_added_\d+$/i, "");
      const rootSourceId =
        rawFlattenedSource &&
        !["null", "undefined", "none"].includes(rawFlattenedSource.toLowerCase()) &&
        rawFlattenedSource !== newQid
          ? rawFlattenedSource
          : sourceQuestionId;

      const origBook =
        sourceBookName ||
        String(srcRow.book_name || srcRow.source_book_name || "").normalize("NFC").trim();
      const origPage = srcRow.final_printed_page ?? srcRow.detected_page_num ?? null;
      const cleanQNum = stripTwinSuffixFromQNum(srcRow.question_number || "1");
      const taxId = srcRow.taxonomy_id ? String(srcRow.taxonomy_id).trim().toUpperCase() : null;
      const syncedItemId =
        srcRow.item_id || (taxId && /-\d{3}$/.test(taxId) ? taxId : null);

      const newRow: Record<string, any> = {
        question_id: newQid,
        parent_question_id: null,
        source_question_id: rootSourceId,
        book_name: ACADEMY_BANK_BOOK_NAME,
        source_book_name: ACADEMY_BANK_BOOK_NAME,
        detected_page_num: srcRow.detected_page_num || 0,
        final_printed_page: origPage ? String(origPage) : null,
        question_number: cleanQNum,
        sub_num: Number(srcRow.sub_num) || 0,
        question: questionText || "(이미지 문항)",
        question_2: question2Text,
        answer: answerText,
        item_id: syncedItemId,
        taxonomy_id: taxId,
        taxonomy_name: srcRow.taxonomy_name || null,
        sub_taxonomy_id: srcRow.sub_taxonomy_id || null,
        sub_taxonomy_name: srcRow.sub_taxonomy_name || null,
        thk_taxonomy_id: srcRow.thk_taxonomy_id || null,
        thk_taxonomy_name: srcRow.thk_taxonomy_name || null,
        difficulty: srcRow.difficulty || "중",
        problem_type: srcRow.problem_type || "SUBJECTIVE",
        derivation_type: "DERIVED",
        is_human_verified: false,
        has_visual: Boolean(imageUrl || image2Url),
        image_url: imageUrl,
        image_2_url: image2Url,
        image_box: imageBox,
        image_2_box: image2Box ? (typeof image2Box === "string" ? image2Box : JSON.stringify(image2Box)) : null,
        raw_source_tags: {
          generated_from: {
            question_id: rootSourceId,
            book_name: origBook || null,
            page: origPage,
            question_number: cleanQNum,
          },
          ...(rootSourceId !== sourceQuestionId
            ? { cropped_via_question_id: sourceQuestionId }
            : {}),
          generated_by: "HUMAN_CROP",
          origin_method: "MANUAL_CROP",
          twin_type: twinKind,
        },
        created_at: nowIso,
        updated_at: nowIso,
      };

      let workingNewRow: Record<string, any> = { ...newRow };
      let { error: insErr } = await authRes.actor.db.from("question_db").insert([workingNewRow]);
      for (let attempt = 0; attempt < 2 && insErr; attempt++) {
        const msg = String(insErr.message || "");
        const dropSource = msg.includes("source_question_id") && "source_question_id" in workingNewRow;
        const dropItem = msg.includes("item_id") && workingNewRow.item_id != null;
        if (!dropSource && !dropItem) break;
        workingNewRow = { ...workingNewRow };
        if (dropSource) delete workingNewRow.source_question_id;
        if (dropItem) workingNewRow.item_id = null;
        insErr = (await authRes.actor.db.from("question_db").insert([workingNewRow])).error;
      }
      if (insErr) {
        return NextResponse.json(
          { success: false, error: insErr.message },
          { status: 500 }
        );
      }

      try {
        await authRes.actor.db.from("question_relation").upsert(
          [
            {
              from_question_id: newQid,
              to_question_id: rootSourceId,
              relation_type: twinKind === "유사" ? "SIMILAR_TO" : "TWIN_OF",
              source: "HUMAN_CROP",
              created_by: authRes.actor.name || authRes.actor.instructorId,
            },
          ],
          { onConflict: "from_question_id,to_question_id,relation_type" }
        );
      } catch {}

      await insertDetailedAuditLog({
        actor: authRes.actor,
        questionId: newQid,
        changeKind: "TWIN_CREATE",
        actionLabel: `쌍둥이/유사 문항 직접 잘라 넣기 (${twinKind})`,
        sourceScreen: "/twin-review",
        sourceLabel: "쌍둥이/유사 문제 검수",
        changedFields: ["book_name", "question", "answer", "image_url"].filter(
          (k) => newRow[k] !== null && newRow[k] !== undefined && newRow[k] !== ""
        ),
        oldValues: {},
        newValues: {
          book_name: newRow.book_name,
          question: newRow.question,
          answer: newRow.answer,
          image_url: newRow.image_url,
        },
        questionSnapshot: buildQuestionSnapshotMeta(newRow),
      });

      return NextResponse.json({
        success: true,
        createdTwin: {
          ...newRow,
          _twin_kind: twinKind,
          _origin_method: "MANUAL_CROP" as TwinOriginMethod,
          _verification: resolveVerificationFromRow(newRow),
          _matched_source_id: sourceQuestionId,
        },
      });
    }

    if (action !== "fetch_book_twins") {
      return NextResponse.json(
        { success: false, error: "알 수 없는 조회 요청입니다." },
        { status: 400 }
      );
    }

    const rawTargetBook = String(body?.targetBook || "").normalize("NFC").trim();
    if (!rawTargetBook) {
      return NextResponse.json(
        { success: false, error: "교재 이름이 지정되지 않았습니다." },
        { status: 400 }
      );
    }
    if (isConfidentialExamText(rawTargetBook) || isDraftEditionBookName(rawTargetBook)) {
      return NextResponse.json({
        success: true,
        targetBook: rawTargetBook,
        actorName: authRes.actor.name,
        canEdit,
        canVerify,
        sourceQuestions: [],
        twinsBySourceId: {},
        unmatchedTwins: [],
      });
    }

    const db = authRes.actor.db;
    const isSelectedBookItselfCompanion =
      COMPANION_TWIN_BOOK_SUFFIX_RE.test(rawTargetBook) || rawTargetBook === "문제은행 (파생)" || isAcademyBankBookName(rawTargetBook);

    // 1) 좌측 원본 교재 문항 및 수록 정보 조회
    const [bookRows, sourceBookRows, tbRes, lineageInfo] = await Promise.all([
      fetchPagedByEq(db, "book_name", rawTargetBook),
      fetchPagedByEq(db, "source_book_name", rawTargetBook),
      db.from("textbook").select("book_id, edition_status").eq("title", rawTargetBook),
      fetchSupersededLineageInfo(db),
    ]);

    const tbRows = tbRes.data || [];
    const nonDraftBooks = tbRows.filter(
      (t: any) => String(t?.edition_status || "").toUpperCase() !== "DRAFT"
    );
    const isOnlyDraftBook = tbRows.length > 0 && nonDraftBooks.length === 0;
    if (isOnlyDraftBook || isDraftEditionBookName(rawTargetBook, lineageInfo)) {
      return NextResponse.json({
        success: true,
        targetBook: rawTargetBook,
        actorName: authRes.actor.name,
        canEdit,
        canVerify,
        sourceQuestions: [],
        twinsBySourceId: {},
        unmatchedTwins: [],
      });
    }

    const placementsByQid = new Map<string, any>();
    const bookIds = nonDraftBooks.map((t: any) => t?.book_id).filter(Boolean);
    if (bookIds.length > 0) {
      let fromPl = 0;
      while (true) {
        const { data } = await db
          .from("textbook_question")
          .select(
            "question_id, page_number, question_number, sub_num, sub_sub_num, sort_order, corner_name, raw_metadata"
          )
          .in("book_id", bookIds)
          .range(fromPl, fromPl + 999);
        if (data && data.length > 0) {
          for (const pl of data) {
            if (pl?.question_id) {
              placementsByQid.set(String(pl.question_id).trim().toLowerCase(), pl);
            }
          }
        }
        if (!data || data.length < 1000) break;
        fromPl += 1000;
      }
    }

    const allHistoricalBookMap = new Map<string, any>();
    const rawBookPoolMap = new Map<string, any>();

    for (const r of [...bookRows, ...sourceBookRows]) {
      if (!r?.question_id || isExcludedRow(r, lineageInfo)) continue;
      if (isOldEditionRowForTarget(r, rawTargetBook)) continue;
      // source_book_name 만 rawTargetBook 이고 book_name 이 전혀 다른 별도 묶음(예: '... 추가문제'로 분리된 행)이면 제외
      const bn = String(r.book_name || "").normalize("NFC").trim();
      const sbn = String(r.source_book_name || "").normalize("NFC").trim();
      if (bn && bn !== rawTargetBook && sbn === rawTargetBook && !placementsByQid.has(String(r.question_id).trim().toLowerCase())) {
        continue;
      }
      const qid = String(r.question_id).trim();
      allHistoricalBookMap.set(qid.toLowerCase(), r);
      if (!r.is_hidden) {
        rawBookPoolMap.set(qid.toLowerCase(), { ...r });
      }
    }

    const applyPlacementMeta = (q: any) => {
      if (!q?.question_id) return;
      const pl = placementsByQid.get(String(q.question_id).trim().toLowerCase());
      if (!pl) return;
      if (Number(pl.sort_order) > 0) q._tq_sort_order = Number(pl.sort_order);
      if (Number(pl.page_number) > 0) q._tq_page_number = Number(pl.page_number);
      if (pl.question_number != null) q._tq_question_number = pl.question_number;
      if (pl.sub_num != null) q._tq_sub_num = pl.sub_num;
      if (pl.sub_sub_num != null) q._tq_sub_sub_num = pl.sub_sub_num;
      if (q.book_name && String(q.book_name).normalize("NFC").trim() !== rawTargetBook) {
        if (Number(pl.page_number) > 0) q.final_printed_page = String(pl.page_number);
        if (pl.question_number != null) q.question_number = String(pl.question_number);
        if (pl.sub_num != null) q.sub_num = Number(pl.sub_num) || 0;
        if (pl.sub_sub_num != null) q.sub_sub_num = Number(pl.sub_sub_num) || 0;
      }
      const rm = pl.raw_metadata && typeof pl.raw_metadata === "object" ? pl.raw_metadata : null;
      if (
        rm &&
        !rm._dropped_images &&
        !rm.image_deleted &&
        typeof rm.image_url === "string" &&
        rm.image_url.trim().includes("ingest/") &&
        !String(q.image_url || "").includes("ingest/")
      ) {
        q.image_url = rm.image_url.trim();
        q.image_2_url =
          !rm.image_2_deleted && typeof rm.image_2_url === "string" && rm.image_2_url.trim()
            ? rm.image_2_url.trim()
            : null;
        if (rm.image_box) q.image_box = rm.image_box;
        if (rm.image_2_box) q.image_2_box = rm.image_2_box;
      }
    };

    const ID_CHUNK = 120;
    const extraPlacedIds = Array.from(placementsByQid.values())
      .map((pl: any) => String(pl.question_id || "").trim())
      .filter((id) => id && !rawBookPoolMap.has(id.toLowerCase()));

    if (extraPlacedIds.length > 0) {
      const chunks: PromiseLike<any>[] = [];
      for (let i = 0; i < extraPlacedIds.length; i += ID_CHUNK) {
        chunks.push(
          db
            .from("question_db")
            .select("*")
            .in("question_id", extraPlacedIds.slice(i, i + ID_CHUNK))
        );
      }
      const resList = await Promise.all(chunks);
      for (const { data } of resList) {
        for (const q of data || []) {
          if (!q?.question_id || isExcludedRow(q, lineageInfo)) continue;
          const k = String(q.question_id).trim().toLowerCase();
          allHistoricalBookMap.set(k, q);
          if (!q.is_hidden && !rawBookPoolMap.has(k)) {
            rawBookPoolMap.set(k, { ...q });
          }
        }
      }
    }

    const rawBookPool = Array.from(rawBookPoolMap.values());
    for (const q of rawBookPool) {
      applyPlacementMeta(q);
    }

    // 🌟 핵심 분리: 동일 교재명(book_name) 내부에 저장된 파생 쌍둥이/유사 문항(예: 중등로지카 코어 7-1 38건, PRO 2-2 워크북 크롭 쌍둥이, -T1/-S1 번호 문항)을
    // 좌측 원본 리스트에서 분리해 우측 쌍둥이 후보로 이동!
    // 단, 과거 매핑 툴(/mapper)에서 기존 추가문제/워크북 원본 문항 자체에 derivation_type='TWIN' 만 찍어 둔 경우(동일 슬롯에 별도 비파생 원본이 없는 경우)는
    // 해당 교재 자신의 원본 문항이므로 좌측 원본으로 유지합니다.
    const nonDerivedSlotSet = new Set<string>();
    if (!isSelectedBookItselfCompanion) {
      for (const q of rawBookPool) {
        const qNumRaw = String(q._tq_question_number ?? q.question_number ?? "").trim();
        const dt = String(q.derivation_type || "").trim().toUpperCase();
        const tags = parseJsonObject(q.raw_source_tags);
        const hasSourceQid = Boolean(
          q.source_question_id &&
            String(q.source_question_id).trim() &&
            String(q.source_question_id).trim() !== String(q.question_id).trim()
        );
        const isExplicitDerived =
          TWIN_QNUM_SUFFIX_RE.test(qNumRaw) ||
          hasSourceQid ||
          Boolean(tags.generated_from) ||
          dt === "DERIVED" ||
          dt === "AI_GENERATED" ||
          dt === "TWIN" ||
          dt === "쌍둥이" ||
          dt === "유사" ||
          dt === "SIMILAR";
        if (!isExplicitDerived) {
          const pg = parsePageInt(q._tq_page_number ?? q.final_printed_page, q.detected_page_num);
          const { baseNum, sub } = parseQNumAndSub(qNumRaw, q._tq_sub_num ?? q.sub_num);
          nonDerivedSlotSet.add(`${pg}|${baseNum}|${sub}`);
        }
      }
    }

    const leftCandidatePool: any[] = [];
    const sameBookTwinCandidates: any[] = [];

    for (const q of rawBookPool) {
      if (isSelectedBookItselfCompanion) {
        leftCandidatePool.push(q);
        continue;
      }
      const qNumRaw = String(q._tq_question_number ?? q.question_number ?? "").trim();
      const dt = String(q.derivation_type || "").trim().toUpperCase();
      const tags = parseJsonObject(q.raw_source_tags);
      const pg = parsePageInt(q._tq_page_number ?? q.final_printed_page, q.detected_page_num);
      const { baseNum, sub } = parseQNumAndSub(qNumRaw, q._tq_sub_num ?? q.sub_num);
      const slotKey = `${pg}|${baseNum}|${sub}`;

      const hasSourceQid = Boolean(
        q.source_question_id &&
          String(q.source_question_id).trim() &&
          String(q.source_question_id).trim() !== String(q.question_id).trim()
      );
      const isSameBookGeneratedOrCroppedTwin =
        TWIN_QNUM_SUFFIX_RE.test(qNumRaw) ||
        hasSourceQid ||
        Boolean(tags.generated_from) ||
        dt === "DERIVED" ||
        dt === "AI_GENERATED" ||
        ((dt === "TWIN" || dt === "쌍둥이" || dt === "유사" || dt === "SIMILAR") &&
          nonDerivedSlotSet.has(slotKey));

      if (isSameBookGeneratedOrCroppedTwin) {
        sameBookTwinCandidates.push(q);
      } else {
        leftCandidatePool.push(q);
      }
    }

    const placedQidSet = new Set<string>(Array.from(placementsByQid.keys()));
    const latestFiltered = filterLatestQuestionsForBook(leftCandidatePool, {
      targetBook: rawTargetBook,
      placedQidSet,
      isManagedDraft: false,
      supersededIds: lineageInfo.publishedSupersededIds,
    });

    const sourceQuestions = sortQuestionsList(latestFiltered.latestRows);

    // 좌측 원본 문항 빠른 매칭 인덱스 구성
    const leftByQidLower = new Map<string, any>();
    const leftByOriginLower = new Map<string, string>();
    const leftByPageAndNum = new Map<string, string>();
    const leftByPageAndBaseNum = new Map<string, string[]>();
    const leftByNumAndSub = new Map<string, string[]>();

    for (const sq of sourceQuestions) {
      const qid = String(sq.question_id).trim();
      const qidLower = qid.toLowerCase();
      leftByQidLower.set(qidLower, sq);

      if (sq.origin_question_id && String(sq.origin_question_id).trim()) {
        leftByOriginLower.set(String(sq.origin_question_id).trim().toLowerCase(), qid);
      }

      const page = parsePageInt(sq._tq_page_number ?? sq.final_printed_page, sq.detected_page_num);
      const { baseNum, sub } = parseQNumAndSub(
        sq._tq_question_number ?? sq.question_number,
        sq._tq_sub_num ?? sq.sub_num
      );

      if (page > 0 && baseNum) {
        const exactKey = `${page}|${baseNum}|${sub}`;
        if (!leftByPageAndNum.has(exactKey)) {
          leftByPageAndNum.set(exactKey, qid);
        }
        const baseKey = `${page}|${baseNum}`;
        const arr = leftByPageAndBaseNum.get(baseKey) || [];
        arr.push(qid);
        leftByPageAndBaseNum.set(baseKey, arr);
      }
      if (baseNum) {
        const numKey = `${baseNum}|${sub}`;
        const arr = leftByNumAndSub.get(numKey) || [];
        arr.push(qid);
        leftByNumAndSub.set(numKey, arr);
      }
    }

    // 다단계 개편(old -> mid -> current) 계보 역추적
    for (let pass = 0; pass < 3; pass++) {
      for (const [histIdLower, histRow] of allHistoricalBookMap.entries()) {
        if (leftByQidLower.has(histIdLower) || leftByOriginLower.has(histIdLower)) {
          const mappedActiveId =
            leftByQidLower.get(histIdLower)?.question_id || leftByOriginLower.get(histIdLower);
          const parentOrigin = String(histRow?.origin_question_id || "").trim().toLowerCase();
          if (mappedActiveId && parentOrigin && !leftByOriginLower.has(parentOrigin)) {
            leftByOriginLower.set(parentOrigin, mappedActiveId);
          }
        }
      }
    }

    const allBookQids = Array.from(
      new Set(
        [
          ...Array.from(allHistoricalBookMap.values()).map((r) => String(r.question_id).trim()),
          ...sourceQuestions.map((r) => String(r.question_id).trim()),
          ...Array.from(leftByOriginLower.keys()),
        ].filter(Boolean)
      )
    );
    const allBookQidSetLower = new Set(allBookQids.map((id) => id.toLowerCase()));

    // ------------------------------------------------------------------------
    // 2) 좌측 교재가 출처인 '직접 잘라 넣은 문항' + 'AI 생성 문항' 정밀 탐색
    //    (과거 /mapper 강제 매칭 문항 및 단순 depth8/depth6 분류 일치 문항은 원천 배제!)
    // ------------------------------------------------------------------------
    const candidateTwinsById = new Map<string, any>();
    const legacyTagMatchById = new Map<string, ParsedLegacySourceTag>();
    const relationByFromLower = new Map<
      string,
      Array<{ toQuestionId: string; relationType: string; source: string }>
    >();

    const addCandidateRow = (row: any) => {
      if (!row?.question_id) return;
      const k = String(row.question_id).trim().toLowerCase();
      if (!k || leftByQidLower.has(k)) return;
      if (row.is_hidden || isExcludedRow(row, lineageInfo)) return;
      if (lineageInfo.publishedSupersededIds.has(k)) return;
      if (!candidateTwinsById.has(k)) {
        candidateTwinsById.set(k, { ...row });
      }
    };

    // 동일 교재명 내부에서 분리된 AI/직접크롭 파생 문항 우선 등록
    for (const sbt of sameBookTwinCandidates) {
      addCandidateRow(sbt);
    }

    // (경로 0) source_question_id 정규 컬럼 + 부분 B-Tree 색인 직접 조회 (가장 빠르고 정확)
    const fetchBySourceQuestionIdColumn = async () => {
      if (allBookQids.length === 0) return;
      const tasks: PromiseLike<any>[] = [];
      for (let i = 0; i < allBookQids.length; i += ID_CHUNK) {
        tasks.push(
          db
            .from("question_db")
            .select("*")
            .in("source_question_id", allBookQids.slice(i, i + ID_CHUNK))
        );
      }
      const results = await Promise.all(tasks);
      for (const { data, error } of results) {
        if (error) {
          // SQL 마이그레이션 미적용 환경에서는 조용히 건너뛰고 기존 JSON/관계 경로 사용
          break;
        }
        for (const r of data || []) addCandidateRow(r);
      }
    };

    // (경로 A) raw_source_tags.generated_from (V3 AI 생성 또는 직접 잘라 넣기 생성 문항)
    const fetchByGeneratedFromJson = async () => {
      const { data: byBookJson } = await db
        .from("question_db")
        .select("*")
        .contains(
          "raw_source_tags",
          JSON.stringify({ generated_from: { book_name: rawTargetBook } })
        );
      for (const r of byBookJson || []) {
        addCandidateRow(r);
      }

      if (allBookQids.length > 0) {
        let jsonArrowFailed = false;
        const arrowTasks: PromiseLike<any>[] = [];
        for (let i = 0; i < allBookQids.length; i += 80) {
          const chunk = allBookQids.slice(i, i + 80);
          arrowTasks.push(
            db
              .from("question_db")
              .select("*")
              .in("raw_source_tags->generated_from->>question_id", chunk)
          );
        }
        const arrowResults = await Promise.all(arrowTasks);
        for (const { data, error } of arrowResults) {
          if (error) {
            jsonArrowFailed = true;
            continue;
          }
          for (const r of data || []) addCandidateRow(r);
        }

        if (jsonArrowFailed) {
          const derivedRows = await fetchPagedByEq(db, "derivation_type", "DERIVED");
          for (const r of derivedRows) {
            const tags = parseJsonObject(r?.raw_source_tags);
            const gf = tags.generated_from;
            if (!gf || typeof gf !== "object") continue;
            const gfQid = String(gf.question_id || "").trim().toLowerCase();
            const gfBook = String(gf.book_name || "").normalize("NFC").trim();
            if ((gfQid && allBookQidSetLower.has(gfQid)) || gfBook === rawTargetBook) {
              addCandidateRow(r);
            }
          }
        }
      }
    };

    // (경로 B) 외부 유사·오답 문제지 PDF에서 직접 문제를 잘라 넣고 raw_source_tags(legacy_tag / similar_tags / 배열)에
    //          "[쌍둥이/유사] {원본교재명}, {쪽}p, {번호}" 태그를 기록한 문항 (예: '문제은행 (파생)' 내 블랙라벨 737문항 등)
    const fetchByDirectCroppedSourceTags = async () => {
      let from = 0;
      const step = 1000;
      while (true) {
        const { data, error } = await db
          .from("question_db")
          .select("*")
          .not("raw_source_tags", "is", null)
          .eq("is_hidden", false)
          .range(from, from + step - 1);
        if (error || !data || data.length === 0) break;

        for (const r of data) {
          if (!r?.question_id) continue;
          const parsedTags = extractLegacySourceTags(r.raw_source_tags);
          if (parsedTags.length === 0) continue;
          const hit = parsedTags.find((pt) => pt.bookName === rawTargetBook);
          if (hit) {
            const k = String(r.question_id).trim().toLowerCase();
            legacyTagMatchById.set(k, hit);
            addCandidateRow(r);
          }
        }

        if (data.length < step) break;
        from += step;
      }
    };

    // (경로 C) 전용 파생 묶음 ("{교재명} 쌍둥이", "{교재명} 유사") — 100% AI 생성 또는 직접 크롭 추가된 문항들
    const fetchByCompanionBundles = async () => {
      if (isSelectedBookItselfCompanion) return;
      const companionNames = [
        `${rawTargetBook} 쌍둥이`,
        `${rawTargetBook} 유사`,
        `${rawTargetBook}_쌍둥이`,
        `${rawTargetBook}_유사`,
      ];
      const [byBook, bySourceBook] = await Promise.all([
        db.from("question_db").select("*").in("book_name", companionNames),
        db.from("question_db").select("*").in("source_book_name", companionNames),
      ]);
      for (const r of [...(byBook.data || []), ...(bySourceBook.data || [])]) {
        addCandidateRow(r);
      }
    };

    // (경로 D) question_relation 테이블 중 LEGACY_BACKFILL(과거 강제 매칭 백필분)이 아닌 실제 생성·크롭 관계만 허용
    const fetchByExplicitCreationRelation = async () => {
      if (allBookQids.length === 0) return;
      try {
        const relTasks: PromiseLike<any>[] = [];
        for (let i = 0; i < allBookQids.length; i += ID_CHUNK) {
          relTasks.push(
            db
              .from("question_relation")
              .select("from_question_id, to_question_id, relation_type, source")
              .in("to_question_id", allBookQids.slice(i, i + ID_CHUNK))
              .in("relation_type", ["TWIN_OF", "SIMILAR_TO"])
          );
        }
        const relResults = await Promise.all(relTasks);
        const fromIdsToFetch: string[] = [];
        for (const { data, error } of relResults) {
          if (error || !Array.isArray(data)) continue;
          for (const rel of data) {
            const srcTag = String(rel?.source || "").trim().toUpperCase();
            // 과거 매핑 툴 강제 매칭 백필분은 제외
            if (srcTag === "LEGACY_BACKFILL") continue;

            const fromId = String(rel?.from_question_id || "").trim();
            const toId = String(rel?.to_question_id || "").trim();
            const rType = String(rel?.relation_type || "").trim().toUpperCase();
            if (!fromId || !toId) continue;
            const fromLower = fromId.toLowerCase();
            const list = relationByFromLower.get(fromLower) || [];
            list.push({ toQuestionId: toId, relationType: rType, source: srcTag });
            relationByFromLower.set(fromLower, list);
            if (!leftByQidLower.has(fromLower)) {
              fromIdsToFetch.push(fromId);
            }
          }
        }
        const uniqueFromIds = Array.from(new Set(fromIdsToFetch));
        if (uniqueFromIds.length > 0) {
          const qTasks: PromiseLike<any>[] = [];
          for (let i = 0; i < uniqueFromIds.length; i += ID_CHUNK) {
            qTasks.push(
              db
                .from("question_db")
                .select("*")
                .in("question_id", uniqueFromIds.slice(i, i + ID_CHUNK))
            );
          }
          const qResults = await Promise.all(qTasks);
          for (const { data } of qResults) {
            for (const r of data || []) addCandidateRow(r);
          }
        }
      } catch {}
    };

    await Promise.all([
      fetchBySourceQuestionIdColumn(),
      fetchByGeneratedFromJson(),
      fetchByDirectCroppedSourceTags(),
      fetchByCompanionBundles(),
      fetchByExplicitCreationRelation(),
    ]);

    const allCandidateTwins = Array.from(candidateTwinsById.values());

    // 이미지 메타데이터 보강 (원본 + 쌍둥이/유사 일괄)
    await hydrateImagesOnServer(db, [...sourceQuestions, ...allCandidateTwins]);

    // 3) 각 쌍둥이/유사 문항의 유형(쌍둥이/유사), 제작 방식(AI / 직접 잘라 넣음) 판별 및 좌측 원본 매칭
    const resolveSourceActiveId = (rawRefId: string): string | null => {
      const clean = String(rawRefId || "").trim();
      if (!clean) return null;
      const lower = clean.toLowerCase();
      if (leftByQidLower.has(lower)) {
        return String(leftByQidLower.get(lower).question_id);
      }
      if (leftByOriginLower.has(lower)) {
        return leftByOriginLower.get(lower)!;
      }
      const hist = allHistoricalBookMap.get(lower);
      if (hist) {
        const p = parsePageInt(hist.final_printed_page, hist.detected_page_num);
        const { baseNum, sub } = parseQNumAndSub(hist.question_number, hist.sub_num);
        if (p > 0 && baseNum) {
          const exact = leftByPageAndNum.get(`${p}|${baseNum}|${sub}`);
          if (exact) return exact;
          const byBase = leftByPageAndBaseNum.get(`${p}|${baseNum}`);
          if (byBase && byBase.length === 1) return byBase[0];
        }
      }
      return null;
    };

    const detectTwinKind = (
      cand: any,
      legacyTag?: ParsedLegacySourceTag
    ): TwinKindLabel => {
      const candLower = String(cand.question_id || "").trim().toLowerCase();
      const tags = parseJsonObject(cand.raw_source_tags);
      const tType = String(tags.twin_type || "").trim();
      if (tType === "쌍둥이" || /^TWIN$/i.test(tType)) return "쌍둥이";
      if (tType === "유사" || /^SIMILAR$/i.test(tType)) return "유사";

      if (legacyTag?.kind) return legacyTag.kind;

      const rels = relationByFromLower.get(candLower);
      if (rels && rels.length > 0) {
        if (rels.some((r) => r.relationType === "TWIN_OF")) return "쌍둥이";
        if (rels.some((r) => r.relationType === "SIMILAR_TO")) return "유사";
      }

      const dType = String(cand.derivation_type || "").trim();
      if (/^유사$|^SIMILAR$/i.test(dType)) return "유사";
      if (/^쌍둥이$|^TWIN$/i.test(dType)) return "쌍둥이";

      const bookStr = `${cand.book_name || ""} ${cand.source_book_name || ""}`;
      if (/쌍둥이|TWIN/i.test(bookStr)) return "쌍둥이";
      if (/유사|SIMILAR/i.test(bookStr)) return "유사";

      const qNumStr = String(cand.question_number || "").trim();
      if (/-(?:TWIN|T)\d+$/i.test(qNumStr)) return "쌍둥이";
      if (/-(?:SIMILAR|S)\d+$/i.test(qNumStr)) return "유사";

      if (/유사/i.test(String(cand.pdf_source || ""))) return "유사";
      if (/오답|쌍둥이/i.test(String(cand.pdf_source || ""))) return "쌍둥이";

      return "파생";
    };

    const twinsBySourceId: Record<string, any[]> = {};
    const unmatchedTwins: any[] = [];

    for (const cand of allCandidateTwins) {
      const candLower = String(cand.question_id || "").trim().toLowerCase();
      const tags = parseJsonObject(cand.raw_source_tags);
      const gf =
        tags.generated_from && typeof tags.generated_from === "object"
          ? tags.generated_from
          : null;
      const legacyTag = legacyTagMatchById.get(candLower);

      let matchedSourceId: string | null = null;

      // 3-1) ID 기반 직접 연결 우선 탐색 (source_question_id 최우선 -> generated_from -> question_relation)
      const refIds: string[] = [];
      if (cand.source_question_id && String(cand.source_question_id).trim()) {
        refIds.push(String(cand.source_question_id).trim());
      }
      if (gf?.question_id) refIds.push(String(gf.question_id));
      const rels = relationByFromLower.get(candLower) || [];
      for (const r of rels) refIds.push(r.toQuestionId);

      for (const refId of refIds) {
        const resolved = resolveSourceActiveId(refId);
        if (resolved) {
          matchedSourceId = resolved;
          break;
        }
      }

      // 3-2) 직접 잘라 넣은 출처 태그("[쌍둥이/유사] 교재명, 74p, 1")의 원본 쪽·번호 매칭
      if (!matchedSourceId && legacyTag) {
        const { baseNum, sub } = parseQNumAndSub(legacyTag.questionNumber, 0);
        if (legacyTag.page > 0 && baseNum) {
          matchedSourceId =
            leftByPageAndNum.get(`${legacyTag.page}|${baseNum}|${sub}`) || null;
          if (!matchedSourceId) {
            const cands = leftByPageAndBaseNum.get(`${legacyTag.page}|${baseNum}`);
            if (cands && cands.length === 1) matchedSourceId = cands[0];
          }
        }
        if (!matchedSourceId && baseNum) {
          const candsByNum = leftByNumAndSub.get(`${baseNum}|${sub}`);
          if (candsByNum && candsByNum.length === 1) matchedSourceId = candsByNum[0];
        }
      }

      // 3-3) generated_from 또는 전용 쌍둥이/유사 묶음·동일교재 파생의 (쪽, 문항번호, 소문항번호) 매칭
      if (!matchedSourceId) {
        const rawPage = gf?.page ?? cand.final_printed_page;
        const rawDetPage = cand.detected_page_num;
        const rawQNum = gf?.question_number ?? cand.question_number;
        const page = parsePageInt(rawPage, rawDetPage);
        const { baseNum, sub } = parseQNumAndSub(rawQNum, cand.sub_num);

        if (page > 0 && baseNum) {
          matchedSourceId = leftByPageAndNum.get(`${page}|${baseNum}|${sub}`) || null;
          if (!matchedSourceId) {
            const candidatesOnPage = leftByPageAndBaseNum.get(`${page}|${baseNum}`);
            if (candidatesOnPage && candidatesOnPage.length === 1) {
              matchedSourceId = candidatesOnPage[0];
            }
          }
        }
        if (!matchedSourceId && baseNum) {
          const candidatesByNum = leftByNumAndSub.get(`${baseNum}|${sub}`);
          if (candidatesByNum && candidatesByNum.length === 1) {
            matchedSourceId = candidatesByNum[0];
          }
        }
      }

      const originMethod = classifyTwinOriginMethod(cand, Boolean(legacyTag));
      const enrichedTwin = {
        ...cand,
        _twin_kind: detectTwinKind(cand, legacyTag),
        _origin_method: originMethod,
        _verification: resolveVerificationFromRow(cand),
        _matched_source_id: matchedSourceId,
      };

      if (matchedSourceId) {
        if (!twinsBySourceId[matchedSourceId]) {
          twinsBySourceId[matchedSourceId] = [];
        }
        twinsBySourceId[matchedSourceId].push(enrichedTwin);
      } else {
        unmatchedTwins.push(enrichedTwin);
      }
    }

    const kindRank: Record<TwinKindLabel, number> = {
      쌍둥이: 0,
      유사: 1,
      파생: 2,
    };
    const sortTwinItems = (list: any[]) =>
      list.sort((a, b) => {
        const kr =
          (kindRank[a._twin_kind as TwinKindLabel] ?? 9) -
          (kindRank[b._twin_kind as TwinKindLabel] ?? 9);
        if (kr !== 0) return kr;
        const qa = String(a.question_number || "");
        const qb = String(b.question_number || "");
        if (qa !== qb) return qa.localeCompare(qb, "ko", { numeric: true });
        return String(a.created_at || "").localeCompare(String(b.created_at || ""));
      });

    for (const key of Object.keys(twinsBySourceId)) {
      sortTwinItems(twinsBySourceId[key]);
    }
    sortTwinItems(unmatchedTwins);

    return NextResponse.json({
      success: true,
      targetBook: rawTargetBook,
      actorName: authRes.actor.name,
      canEdit,
      canVerify,
      sourceQuestions,
      twinsBySourceId,
      unmatchedTwins,
    });
  } catch (err: any) {
    console.error("[/api/twin-review POST] 오류:", err);
    return NextResponse.json(
      {
        success: false,
        error: err?.message || "쌍둥이·유사 문항 조회 중 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}

export async function PUT(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "");
    const userToken = body?.userToken || null;

    const authRes = await authenticateQuestionActor(req, userToken);
    if (!authRes.ok) {
      return NextResponse.json(
        { success: false, error: authRes.error },
        { status: authRes.status }
      );
    }

    if (authRes.actor.roleUpper === "GUEST") {
      return NextResponse.json(
        { success: false, error: "⛔ 체험/읽기전용 계정은 수정 또는 검수를 수행할 수 없습니다." },
        { status: 403 }
      );
    }

    // 1) 3단계 사람 검수 처리 (1차 / 2차 / 3차)
    if (action === "verify_stage") {
      if (!authRes.perms.accessTwinReview) {
        return NextResponse.json(
          { success: false, error: "⛔ 쌍둥이/유사 문제 검수 권한이 없습니다." },
          { status: 403 }
        );
      }

      const questionId = String(body?.questionId || "").trim();
      const stageNum = Number(body?.stage);
      const mode = String(body?.mode || "approve");

      if (!questionId || (stageNum !== 1 && stageNum !== 2 && stageNum !== 3)) {
        return NextResponse.json(
          { success: false, error: "유효한 문항 ID와 검수 단계(1~3차)가 필요합니다." },
          { status: 400 }
        );
      }

      const { data: beforeRow, error: fetchErr } = await authRes.actor.db
        .from("question_db")
        .select("*")
        .eq("question_id", questionId)
        .maybeSingle();

      if (fetchErr || !beforeRow) {
        return NextResponse.json(
          { success: false, error: fetchErr?.message || "검수할 문항을 찾을 수 없습니다." },
          { status: 404 }
        );
      }

      const prevVer = resolveVerificationFromRow(beforeRow);
      const verifierName = String(authRes.actor.name || "").trim() || "검수자";
      const nowIso = new Date().toISOString();

      let nextS1: TwinStageRecord | null = prevVer.stage1;
      let nextS2: TwinStageRecord | null = prevVer.stage2;
      let nextS3: TwinStageRecord | null = prevVer.stage3;

      if (mode === "revoke") {
        if (stageNum === 1) {
          nextS1 = null;
          nextS2 = null;
          nextS3 = null;
        } else if (stageNum === 2) {
          nextS2 = null;
          nextS3 = null;
        } else if (stageNum === 3) {
          nextS3 = null;
        }
      } else {
        if (stageNum === 1) {
          nextS1 = {
            verified: true,
            verifier: verifierName,
            verified_at: nowIso,
          };
        } else if (stageNum === 2) {
          if (!prevVer.stage1?.verified) {
            return NextResponse.json(
              { success: false, error: "1차 검수를 먼저 완료한 후 2차 검수를 진행해 주세요." },
              { status: 400 }
            );
          }
          nextS2 = {
            verified: true,
            verifier: verifierName,
            verified_at: nowIso,
          };
        } else if (stageNum === 3) {
          if (!prevVer.stage1?.verified || !prevVer.stage2?.verified) {
            return NextResponse.json(
              { success: false, error: "2차 검수를 먼저 완료한 후 3차 검수를 진행해 주세요." },
              { status: 400 }
            );
          }
          nextS3 = {
            verified: true,
            verifier: verifierName,
            verified_at: nowIso,
          };
        }
      }

      const nextCurrentStage: 0 | 1 | 2 | 3 = nextS1?.verified
        ? nextS2?.verified
          ? nextS3?.verified
            ? 3
            : 2
          : 1
        : 0;

      const nextVerification: TwinVerificationState = {
        current_stage: nextCurrentStage,
        stage1: nextS1,
        stage2: nextS2,
        stage3: nextS3,
      };

      // raw_source_tags 가 원래 배열(["[유사] 블랙라벨..."])이었더라도 기존 태그를 보존하며 twin_verification 저장
      const nextRawSourceTags = buildMergedRawSourceTagsForUpdate(
        beforeRow.raw_source_tags,
        { twin_verification: nextVerification }
      );
      const nextHumanVerified = nextCurrentStage >= 1;

      const { error: updErr } = await authRes.actor.db
        .from("question_db")
        .update({
          raw_source_tags: nextRawSourceTags,
          is_human_verified: nextHumanVerified,
          updated_at: nowIso,
        })
        .eq("question_id", questionId);

      if (updErr) {
        return NextResponse.json(
          { success: false, error: updErr.message },
          { status: 500 }
        );
      }

      const actionLabel =
        mode === "revoke"
          ? `${stageNum}차 검수 취소 (${nextCurrentStage === 0 ? "미검수" : `${nextCurrentStage}차 유지`})`
          : `${stageNum}차 검수 완료 (${verifierName})`;

      await insertDetailedAuditLog({
        actor: authRes.actor,
        questionId,
        changeKind: "TWIN_VERIFY",
        actionLabel,
        sourceScreen: "/twin-review",
        sourceLabel: "쌍둥이/유사 문제 검수",
        changedFields: ["twin_verification", "is_human_verified"],
        oldValues: {
          twin_verification: prevVer,
          is_human_verified: Boolean(beforeRow.is_human_verified),
        },
        newValues: {
          twin_verification: nextVerification,
          is_human_verified: nextHumanVerified,
        },
        questionSnapshot: buildQuestionSnapshotMeta(beforeRow),
      });

      return NextResponse.json({
        success: true,
        verification: nextVerification,
        is_human_verified: nextHumanVerified,
        raw_source_tags: nextRawSourceTags,
      });
    }

    // 2) 간편 문제 텍스트 & 이미지 수정 저장
    if (action === "save_simple_edit") {
      const canEdit =
        authRes.perms.edit || authRes.actor.allowedMenus.includes("/twin-review");
      if (!canEdit) {
        return NextResponse.json(
          {
            success: false,
            error: "⛔ 문항 및 이미지 수정 권한이 없습니다.",
          },
          { status: 403 }
        );
      }

      const questionId = String(body?.questionId || "").trim();
      const patch = body?.updateData;
      if (!questionId || !patch || typeof patch !== "object") {
        return NextResponse.json(
          { success: false, error: "수정할 문항 ID와 데이터가 필요합니다." },
          { status: 400 }
        );
      }

      const allowedKeys = [
        "question",
        "question_2",
        "answer",
        "image_url",
        "image_2_url",
        "image_box",
        "image_2_box",
      ] as const;
      const safeUpdateData: Record<string, any> = {};
      for (const key of allowedKeys) {
        if (Object.prototype.hasOwnProperty.call(patch, key)) {
          safeUpdateData[key] = patch[key];
        }
      }

      const textbookUpdateData: Record<string, any> = {};
      if (Object.prototype.hasOwnProperty.call(safeUpdateData, "question")) {
        textbookUpdateData.question = safeUpdateData.question;
      }
      if (Object.prototype.hasOwnProperty.call(safeUpdateData, "answer")) {
        textbookUpdateData.answer = safeUpdateData.answer;
      }

      const updRes = await executeAuditedQuestionUpdate({
        actor: authRes.actor,
        questionId,
        updateData: safeUpdateData,
        textbookUpdateData:
          Object.keys(textbookUpdateData).length > 0 ? textbookUpdateData : undefined,
        sourceScreen: "/twin-review",
        sourceLabel: "쌍둥이/유사 문제 검수",
        actionLabel: body?.actionLabel
          ? String(body.actionLabel)
          : "쌍둥이/유사 문항 간편 수정",
      });

      if (!updRes.ok) {
        return NextResponse.json(
          { success: false, error: updRes.error },
          { status: updRes.status }
        );
      }

      return NextResponse.json({
        success: true,
        changedFields: updRes.changedFields,
      });
    }

    // 3) 이미지 크롭/업로드 (question_images 스토리지 버킷)
    if (action === "upload_image") {
      const canEdit =
        authRes.perms.edit || authRes.actor.allowedMenus.includes("/twin-review");
      if (!canEdit) {
        return NextResponse.json(
          { success: false, error: "⛔ 문항 이미지 업로드 권한이 없습니다." },
          { status: 403 }
        );
      }

      const { imageBase64, fileName, contentType = "image/png" } = body;
      if (!imageBase64 || !fileName) {
        return NextResponse.json(
          { success: false, error: "이미지 데이터 또는 파일명이 누락되었습니다." },
          { status: 400 }
        );
      }

      const base64Clean = String(imageBase64).replace(/^data:[^;]+;base64,/, "");
      const buffer = Buffer.from(base64Clean, "base64");

      let { error: uploadErr } = await authRes.actor.db.storage
        .from("question_images")
        .upload(fileName, buffer, { contentType, upsert: false });

      if (uploadErr && /already exists|Duplicate/i.test(uploadErr.message || "")) {
        const retry = await authRes.actor.db.storage
          .from("question_images")
          .upload(fileName, buffer, { contentType, upsert: true });
        uploadErr = retry.error;
      }

      if (uploadErr) {
        return NextResponse.json(
          { success: false, error: uploadErr.message },
          { status: 500 }
        );
      }

      const supabaseUrl =
        process.env.NEXT_PUBLIC_SUPABASE_URL || "https://kfwlmbwornivkrvoeqdh.supabase.co";
      const publicUrl = `${supabaseUrl}/storage/v1/object/public/question_images/${fileName}`;
      return NextResponse.json({ success: true, publicUrl });
    }

    return NextResponse.json(
      { success: false, error: "알 수 없는 요청입니다." },
      { status: 400 }
    );
  } catch (err: any) {
    console.error("[/api/twin-review PUT] 오류:", err);
    return NextResponse.json(
      {
        success: false,
        error: err?.message || "서버 처리 중 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}
