// src/app/api/question-audit-logs/route.ts
// LOGICA FACTORY 문항 수정 이력 조회(GET) · 클라이언트 배치 로깅(POST) · 최고관리자 전용 원복/메모(PATCH) · 이력 삭제(DELETE)

import { NextRequest, NextResponse } from "next/server";
import {
  QUESTION_FIELD_LABELS,
  applyInPlaceQuestionDbPatch,
  authenticateQuestionActor,
  buildQuestionSnapshotMeta,
  deleteTriggerLogsAfter,
  getLatestLogIdForQuestion,
  insertDetailedAuditLog,
  syncTextbookQuestionAfterPatch,
  type QuestionAuditChangeKind,
} from "@/lib/questionMutationAuditServer";
import { isMissingV3ColumnError, stripV3QuestionColumns } from "@/lib/questionDbRow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function asObj(v: any): Record<string, any> {
  if (!v) return {};
  if (typeof v === "string") {
    try {
      const parsed = JSON.parse(v);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof v === "object" && !Array.isArray(v) ? v : {};
}

export async function GET(req: NextRequest) {
  const auth = await authenticateQuestionActor(req);
  if (!auth.ok) {
    return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });
  }
  const { actor, perms } = auth;

  if (!actor.isStrictSuperAdmin && !perms.viewHistory) {
    return NextResponse.json(
      { success: false, error: "문항 수정 이력 페이지 열람 권한이 없습니다." },
      { status: 403 }
    );
  }

  const sp = req.nextUrl.searchParams;
  const q = (sp.get("q") || "").trim().toLowerCase();
  const kindFilter = (sp.get("kind") || "ALL").trim();
  const screenFilter = (sp.get("screen") || "ALL").trim();
  const tenantFilter = (sp.get("tenant") || "ALL").trim();
  const actorFilter = (sp.get("actor") || "ALL").trim();
  const dateFrom = (sp.get("dateFrom") || "").trim();
  const dateTo = (sp.get("dateTo") || "").trim();
  const includeSystem = actor.isStrictSuperAdmin && sp.get("includeSystem") === "1";
  const limit = Math.min(300, Math.max(20, Number(sp.get("limit") || 150)));

  let dbQuery = actor.db
    .from("question_revision_log")
    .select("*")
    .order("log_id", { ascending: false })
    .limit(1200);

  if (!includeSystem) {
    dbQuery = dbQuery.not("changed_by", "is", null).neq("changed_by", "__ephemeral__");
  }
  if (dateFrom) {
    dbQuery = dbQuery.gte("changed_at", `${dateFrom}T00:00:00+09:00`);
  }
  if (dateTo) {
    dbQuery = dbQuery.lte("changed_at", `${dateTo}T23:59:59.999+09:00`);
  }

  const { data: rawLogs, error: logErr } = await dbQuery;
  if (logErr) {
    return NextResponse.json(
      { success: false, error: `수정 이력 조회 실패: ${logErr.message}` },
      { status: 500 }
    );
  }

  const rows = Array.isArray(rawLogs) ? rawLogs : [];

  // 스냅샷이 없는 구 로그들을 위해 question_db 현재 정보 일괄 보강
  const needSnapIds = Array.from(
    new Set(
      rows
        .filter((r) => {
          const nv = asObj(r.new_values);
          return !nv._meta?.question_snapshot && r.question_id && r.question_id !== "*";
        })
        .map((r) => String(r.question_id))
    )
  );

  const liveQuestionMap = new Map<string, any>();
  for (let i = 0; i < needSnapIds.length; i += 150) {
    const chunk = needSnapIds.slice(i, i + 150);
    const { data: qRows } = await actor.db
      .from("question_db")
      .select(
        "question_id, book_name, source_book_name, final_printed_page, detected_page_num, question_number, sub_num, taxonomy_id, taxonomy_name, difficulty, content_locked"
      )
      .in("question_id", chunk);
    for (const qr of qRows || []) {
      liveQuestionMap.set(String(qr.question_id), qr);
    }
  }

  const actorOptionsSet = new Set<string>();
  const tenantOptionsMap = new Map<string, string>();
  const screenOptionsMap = new Map<string, string>();
  const kindOptionsSet = new Set<string>();

  const normalizedItems: any[] = [];

  for (const r of rows) {
    const oldObj = asObj(r.old_values);
    const newObj = asObj(r.new_values);
    const meta = asObj(newObj._meta);

    // 최고관리자가 남긴 흔적이 혹시라도 있으면 원천 제외
    if (
      String(meta.actor_role || "").toUpperCase() === "SUPER_ADMIN" ||
      String(meta.actor_position || "").includes("최고관리자")
    ) {
      continue;
    }

    // 최고관리자가 아닌 경우 본인 소속 학원(tenant_id)의 수정 이력만 조회 가능
    const rowTenantId = meta.tenant_id ? String(meta.tenant_id) : null;
    if (!actor.isStrictSuperAdmin) {
      if (!actor.tenantId || rowTenantId !== actor.tenantId) {
        continue;
      }
    }

    const actorName = String(meta.actor_name || r.changed_by || "시스템").trim();
    const tenantName = String(meta.tenant_name || (rowTenantId ? "지점" : "공통")).trim();
    const sourceScreen = String(meta.source_screen || "legacy").trim();
    const sourceLabel = String(
      meta.source_label ||
        (r.change_kind === "DISPUTE_RESOLVE" || String(r.reason || "").includes("제보")
          ? "문항 오류 제보 관리"
          : "시스템 / 이전 로그")
    ).trim();
    const changeKind = String(r.change_kind || "QUESTION_EDIT").trim();

    actorOptionsSet.add(actorName);
    if (rowTenantId) tenantOptionsMap.set(rowTenantId, tenantName);
    screenOptionsMap.set(sourceScreen, sourceLabel);
    kindOptionsSet.add(changeKind);

    const liveQ = liveQuestionMap.get(String(r.question_id));
    const snapshot =
      meta.question_snapshot ||
      (liveQ ? buildQuestionSnapshotMeta(liveQ) : null) ||
      (oldObj._deleted_row ? buildQuestionSnapshotMeta(oldObj._deleted_row) : null);

    // _meta, _deleted_row 등 내부 메타 키를 제외한 순수 변경 필드 diff 추출
    const cleanOld: Record<string, any> = {};
    const cleanNew: Record<string, any> = {};
    for (const [k, v] of Object.entries(oldObj)) {
      if (!k.startsWith("_")) cleanOld[k] = v;
    }
    for (const [k, v] of Object.entries(newObj)) {
      if (!k.startsWith("_")) cleanNew[k] = v;
    }
    const diffKeys = Array.from(
      new Set([
        ...(Array.isArray(meta.changed_fields) ? meta.changed_fields : []),
        ...Object.keys(cleanOld),
        ...Object.keys(cleanNew),
      ])
    ).filter((k) => !k.startsWith("_"));

    const diffs = diffKeys.map((field) => ({
      field,
      label: QUESTION_FIELD_LABELS[field] || field,
      before: Object.prototype.hasOwnProperty.call(cleanOld, field) ? cleanOld[field] : null,
      after: Object.prototype.hasOwnProperty.call(cleanNew, field) ? cleanNew[field] : null,
    }));

    if (kindFilter !== "ALL" && changeKind !== kindFilter) continue;
    if (screenFilter !== "ALL" && sourceScreen !== screenFilter) continue;
    if (tenantFilter !== "ALL" && rowTenantId !== tenantFilter) continue;
    if (actorFilter !== "ALL" && actorName !== actorFilter) continue;

    if (q) {
      const hay = [
        r.question_id,
        actorName,
        meta.actor_role_display,
        tenantName,
        sourceLabel,
        meta.action_label,
        r.reason,
        snapshot?.book_name,
        snapshot?.question_number,
        snapshot?.taxonomy_id,
        snapshot?.taxonomy_name,
        JSON.stringify(cleanOld),
        JSON.stringify(cleanNew),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) continue;
    }

    normalizedItems.push({
      log_id: Number(r.log_id),
      question_id: String(r.question_id),
      change_kind: changeKind,
      action_label: String(meta.action_label || changeKind),
      changed_at: r.changed_at,
      changed_by_display: String(r.changed_by || actorName),
      reason: String(r.reason || ""),
      actor: {
        id: meta.actor_id || null,
        name: actorName,
        role: meta.actor_role || "",
        position: meta.actor_position || "",
        role_display: meta.actor_role_display || "",
        tenant_id: rowTenantId,
        tenant_name: tenantName,
      },
      source: {
        screen: sourceScreen,
        label: sourceLabel,
      },
      question_snapshot: snapshot,
      diffs,
      has_deleted_backup: Boolean(oldObj._deleted_row),
      reverted_at: meta.reverted_at || null,
      reverted_by: meta.reverted_by || null,
      admin_memo: meta.admin_memo || null,
    });
  }

  return NextResponse.json({
    success: true,
    canManage: actor.isStrictSuperAdmin,
    totalMatched: normalizedItems.length,
    items: normalizedItems.slice(0, limit),
    facets: {
      actors: Array.from(actorOptionsSet).sort((a, b) => a.localeCompare(b, "ko")),
      tenants: Array.from(tenantOptionsMap.entries()).map(([id, name]) => ({ id, name })),
      screens: Array.from(screenOptionsMap.entries()).map(([screen, label]) => ({
        screen,
        label,
      })),
      kinds: Array.from(kindOptionsSet),
    },
  });
}

// 클라이언트 일괄 도구(/qdb-upload, /book-upload 등)에서 감사 로그 제출 시 사용
export async function POST(req: NextRequest) {
  const auth = await authenticateQuestionActor(req);
  if (!auth.ok) {
    return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });
  }
  const { actor } = auth;

  // 최고관리자의 작업은 어떤 경우에도 로그를 남기지 않음
  if (actor.isStrictSuperAdmin) {
    return NextResponse.json({ success: true, skippedSuperAdmin: true });
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: "JSON 본문이 필요합니다." }, { status: 400 });
  }

  const entries: any[] = Array.isArray(body?.entries) ? body.entries.slice(0, 100) : [];
  for (const entry of entries) {
    await insertDetailedAuditLog({
      actor,
      questionId: String(entry.questionId || "*"),
      changeKind: (entry.changeKind || "BULK_UPLOAD") as QuestionAuditChangeKind,
      actionLabel: String(entry.actionLabel || "일괄 업로드 반영"),
      sourceScreen: String(entry.sourceScreen || "/qdb-upload"),
      sourceLabel: String(entry.sourceLabel || "문제 DB 업로드"),
      changedFields: Array.isArray(entry.changedFields) ? entry.changedFields : [],
      oldValues: entry.oldValues && typeof entry.oldValues === "object" ? entry.oldValues : {},
      newValues: entry.newValues && typeof entry.newValues === "object" ? entry.newValues : {},
      questionSnapshot: entry.questionSnapshot || null,
      extraNote: entry.extraNote ? String(entry.extraNote) : undefined,
    });
  }

  return NextResponse.json({ success: true, logged: entries.length });
}

// 🌟 최고관리자 전용: 수정 전 상태로 원복(revert) 또는 관리자 메모 수정(update_memo)
export async function PATCH(req: NextRequest) {
  const auth = await authenticateQuestionActor(req);
  if (!auth.ok) {
    return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });
  }
  const { actor } = auth;

  if (!actor.isStrictSuperAdmin) {
    return NextResponse.json(
      {
        success: false,
        error: "⛔ 최고관리자 외에는 문항 수정 이력 페이지의 데이터를 수정하거나 원복할 수 없습니다.",
      },
      { status: 403 }
    );
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: "JSON 본문이 필요합니다." }, { status: 400 });
  }

  const logId = Number(body?.logId);
  const action = String(body?.action || "");
  if (!Number.isFinite(logId) || logId <= 0) {
    return NextResponse.json({ success: false, error: "유효한 logId가 필요합니다." }, { status: 400 });
  }

  const { data: logRow, error: fetchErr } = await actor.db
    .from("question_revision_log")
    .select("*")
    .eq("log_id", logId)
    .maybeSingle();

  if (fetchErr || !logRow) {
    return NextResponse.json(
      { success: false, error: "해당 수정 이력을 찾을 수 없습니다." },
      { status: 404 }
    );
  }

  const oldObj = asObj(logRow.old_values);
  const newObj = asObj(logRow.new_values);
  const meta = asObj(newObj._meta);

  if (action === "update_memo") {
    const nextMemo = String(body?.adminMemo ?? "").trim();
    const updatedNewValues = {
      ...newObj,
      _meta: {
        ...meta,
        admin_memo: nextMemo || null,
      },
    };
    const { error: updErr } = await actor.db
      .from("question_revision_log")
      .update({ new_values: updatedNewValues })
      .eq("log_id", logId);
    if (updErr) {
      return NextResponse.json({ success: false, error: updErr.message }, { status: 500 });
    }
    return NextResponse.json({ success: true });
  }

  if (action === "revert") {
    const qid = String(logRow.question_id || "").trim();
    if (!qid || qid === "*") {
      return NextResponse.json(
        { success: false, error: "일괄 요약 로그는 개별 문항 원복 대상이 아닙니다." },
        { status: 400 }
      );
    }

    const kind = String(logRow.change_kind || "");

    // 1) 완전 삭제된 문항 복원
    if (kind === "QUESTION_DELETE" && oldObj._deleted_row) {
      const restoreRow = { ...oldObj._deleted_row };
      delete restoreRow.raw_metadata;
      let { error: insErr } = await actor.db
        .from("question_db")
        .upsert(restoreRow, { onConflict: "question_id" });
      if (insErr && isMissingV3ColumnError(insErr)) {
        const retry = await actor.db
          .from("question_db")
          .upsert(stripV3QuestionColumns(restoreRow), { onConflict: "question_id" });
        insErr = retry.error;
      }
      if (insErr) {
        return NextResponse.json(
          { success: false, error: `삭제 문항 복원 실패: ${insErr.message}` },
          { status: 500 }
        );
      }
      if (Array.isArray(oldObj._deleted_tq_rows) && oldObj._deleted_tq_rows.length > 0) {
        for (const tq of oldObj._deleted_tq_rows) {
          const copyTq = { ...tq };
          delete copyTq.tq_id;
          await actor.db.from("textbook_question").insert(copyTq);
        }
      }
    } else if (
      kind === "QUESTION_CREATE" ||
      kind === "QUESTION_CLONE" ||
      kind === "TWIN_CREATE"
    ) {
      // 2) 새로 추가/복제/생성된 문항 원복 -> 출제 숨김 및 수록 해제 (또는 학생 기록 없으면 삭제)
      const prevLogId = await getLatestLogIdForQuestion(actor.db, qid);
      await actor.db.from("textbook_question").delete().eq("question_id", qid);
      await actor.db.from("question_db").update({ is_hidden: true }).eq("question_id", qid);
      await deleteTriggerLogsAfter(actor.db, qid, prevLogId);
    } else {
      // 3) 일반 수정 / 이미지 수정 / 분류 변경 / 숨김 처리 원복 -> old_values 의 필드들로 복구
      const restorePatch: Record<string, any> = {};
      for (const [k, v] of Object.entries(oldObj)) {
        if (!k.startsWith("_")) {
          restorePatch[k] = v;
        }
      }
      if (Object.keys(restorePatch).length === 0) {
        return NextResponse.json(
          { success: false, error: "복원할 수정 전(old_values) 필드 데이터가 없습니다." },
          { status: 400 }
        );
      }

      const { data: currentQ } = await actor.db
        .from("question_db")
        .select("*")
        .eq("question_id", qid)
        .maybeSingle();

      if (!currentQ) {
        return NextResponse.json(
          { success: false, error: "현재 DB에 해당 문항이 존재하지 않아 원복할 수 없습니다." },
          { status: 404 }
        );
      }

      const patchRes = await applyInPlaceQuestionDbPatch({
        db: actor.db,
        questionId: qid,
        beforeRow: currentQ,
        updateData: restorePatch,
      });
      if (!patchRes.ok) {
        return NextResponse.json({ success: false, error: patchRes.error }, { status: 500 });
      }
      await syncTextbookQuestionAfterPatch({
        db: actor.db,
        questionId: qid,
        updateData: restorePatch,
      });
    }

    const updatedNewValues = {
      ...newObj,
      _meta: {
        ...meta,
        reverted_at: new Date().toISOString(),
        reverted_by: actor.name,
      },
    };
    await actor.db
      .from("question_revision_log")
      .update({ new_values: updatedNewValues })
      .eq("log_id", logId);

    return NextResponse.json({ success: true });
  }

  return NextResponse.json({ success: false, error: "지원하지 않는 action입니다." }, { status: 400 });
}

// 🌟 최고관리자 전용: 수정 이력 삭제
export async function DELETE(req: NextRequest) {
  const auth = await authenticateQuestionActor(req);
  if (!auth.ok) {
    return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });
  }
  const { actor } = auth;

  if (!actor.isStrictSuperAdmin) {
    return NextResponse.json(
      {
        success: false,
        error: "⛔ 최고관리자 외에는 문항 수정 이력을 삭제할 수 없습니다.",
      },
      { status: 403 }
    );
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: "JSON 본문이 필요합니다." }, { status: 400 });
  }

  const logIds: number[] = Array.isArray(body?.logIds)
    ? body.logIds.map((n: any) => Number(n)).filter((n: number) => Number.isFinite(n) && n > 0)
    : [];
  if (logIds.length === 0) {
    return NextResponse.json({ success: false, error: "삭제할 logIds가 없습니다." }, { status: 400 });
  }

  const { error: delErr } = await actor.db
    .from("question_revision_log")
    .delete()
    .in("log_id", logIds);

  if (delErr) {
    return NextResponse.json({ success: false, error: delErr.message }, { status: 500 });
  }

  return NextResponse.json({ success: true, deletedCount: logIds.length });
}
