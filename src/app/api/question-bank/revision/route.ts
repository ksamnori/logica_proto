// src/app/api/question-bank/revision/route.ts
// 잠긴 문항(학생 기록·출간본 연결)을 고쳐야 할 때: 기존 문항은 그대로 두고
// 새 문항을 만든 뒤 REVISION_OF(개편본) 관계로 연결합니다.

import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { verifyQuestionBankStaff } from "@/lib/questionBankStaffGuard";
import {
  buildQuestionDbInsertRow,
  isMissingV3ColumnError,
  stripV3QuestionColumns,
} from "@/lib/questionDbRow";
import { invalidateSupersededLineageCache } from "@/lib/questionLatestVersionFilter";
import {
  authenticateQuestionActor,
  buildQuestionSnapshotMeta,
  computeQuestionFieldDiffs,
  insertDetailedAuditLog,
} from "@/lib/questionMutationAuditServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_ITEMS = 200;

interface RevisionItemInput {
  legacy_question_id?: string;
  record?: Record<string, any>;
}

export async function POST(req: NextRequest) {
  const auth = await verifyQuestionBankStaff(req, ["/qdb-upload", "/manuscript-review", "action_edit_question"]);
  if (!auth.ok) return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });
  const { staff } = auth;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: "JSON 본문이 필요합니다." }, { status: 400 });
  }

  const items: RevisionItemInput[] = Array.isArray(body?.items) ? body.items : [];
  const bookName = String(body?.book_name || "").normalize("NFC").trim();
  const reason = String(body?.reason || "잠긴 문항 수정 요청 → 개편 문항 생성").slice(0, 300);
  if (items.length === 0) {
    return NextResponse.json({ success: false, error: "items가 비어 있습니다." }, { status: 400 });
  }
  if (items.length > MAX_ITEMS) {
    return NextResponse.json({ success: false, error: `한 번에 최대 ${MAX_ITEMS}건까지 처리합니다.` }, { status: 400 });
  }

  const legacyIds = Array.from(
    new Set(items.map((it) => String(it.legacy_question_id || "").trim()).filter(Boolean))
  );
  const authActorRes = await authenticateQuestionActor(req);
  const { data: legacyRows, error: legacyErr } = await staff.db
    .from("question_db")
    .select("*")
    .in("question_id", legacyIds);
  if (legacyErr) {
    return NextResponse.json({ success: false, error: `기존 문항 조회 실패: ${legacyErr.message}` }, { status: 500 });
  }
  const legacyMap = new Map((legacyRows || []).map((r: any) => [String(r.question_id), r]));

  const created: Array<{ legacy_question_id: string; new_question_id: string }> = [];
  const failed: Array<{ legacy_question_id: string; error: string }> = [];

  for (const it of items) {
    const legacyId = String(it.legacy_question_id || "").trim();
    const record = it.record && typeof it.record === "object" ? it.record : null;
    if (!legacyId || !record) {
      failed.push({ legacy_question_id: legacyId, error: "legacy_question_id 또는 record 누락" });
      continue;
    }
    const legacy = legacyMap.get(legacyId);
    if (!legacy) {
      failed.push({ legacy_question_id: legacyId, error: "기존 문항이 DB에 없습니다." });
      continue;
    }

    const newId = randomUUID();
    const preservedSourceId =
      record.source_question_id ?? legacy.source_question_id ?? undefined;
    const row = buildQuestionDbInsertRow(
      {
        ...record,
        question_id: newId,
        origin_question_id: legacyId,
        ...(preservedSourceId ? { source_question_id: preservedSourceId } : {}),
      },
      bookName || String(legacy.book_name || "")
    );
    // 새 문항은 해시를 다시 계산하게 둔다 (기존 문항 해시를 복사하면 자동 재연결 로직이 혼동함)
    delete row.content_hash;

    let { error: insErr } = await staff.db.from("question_db").insert(row);
    if (insErr && isMissingV3ColumnError(insErr)) {
      const retry = await staff.db.from("question_db").insert(stripV3QuestionColumns(row));
      insErr = retry.error;
    }
    if (insErr) {
      failed.push({ legacy_question_id: legacyId, error: insErr.message });
      continue;
    }

    const { error: relErr } = await staff.db.from("question_relation").upsert(
      {
        from_question_id: newId,
        to_question_id: legacyId,
        relation_type: "REVISION_OF",
        source: "HUMAN",
        note: reason,
        created_by: staff.name,
      },
      { onConflict: "from_question_id,to_question_id,relation_type", ignoreDuplicates: true }
    );
    if (relErr) {
      // 관계 테이블이 없는 환경(마이그레이션 전)이어도 origin_question_id 로 계보는 남는다
      console.warn("[question-bank/revision] relation insert skipped:", relErr.message);
    }
    created.push({ legacy_question_id: legacyId, new_question_id: newId });

    if (authActorRes.ok && !authActorRes.actor.isStrictSuperAdmin) {
      const diff = computeQuestionFieldDiffs(legacy, row);
      await insertDetailedAuditLog({
        actor: authActorRes.actor,
        questionId: newId,
        changeKind: "REVISION_CREATE",
        actionLabel: "잠긴 문항 개편본(REVISION_OF) 생성",
        sourceScreen: "/qdb-upload",
        sourceLabel: "문제 DB 업로드",
        changedFields: diff.changedFields.length > 0 ? diff.changedFields : ["question", "answer"],
        oldValues: diff.changedFields.length > 0 ? diff.oldValues : { question: legacy.question, answer: legacy.answer },
        newValues: diff.changedFields.length > 0 ? diff.newValues : { question: row.question, answer: row.answer },
        questionSnapshot: buildQuestionSnapshotMeta(row),
        extraNote: reason,
      });
    }
  }

  if (created.length > 0) {
    invalidateSupersededLineageCache();
  }

  return NextResponse.json({ success: failed.length === 0, created, failed });
}
