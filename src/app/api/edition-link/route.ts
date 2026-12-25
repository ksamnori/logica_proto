// src/app/api/edition-link/route.ts
// 구판 문항 ↔ 개정 초안 문항 연결 확인 (최고관리자 전용)
// GET            : 비교할 수 있는 교재 목록
// GET ?book=키   : 해당 교재에서 '같은 문제'로 보이는 짝 목록 + 저장된 결정
// POST           : 결정 저장 {book, decision: SAME|DIFFERENT|PENDING, pairs:[{draft_id, old_id}]}
//   - SAME      → question_relation 에 SAME_AS(초안→구판) 추가
//   - DIFFERENT → 초안 문항의 raw_source_tags.edition_link 에 기록
//   - PENDING   → 위 두 기록을 지움 (되돌리기)
// 구판 문항과 학생 기록은 어떤 경우에도 고치지 않습니다.
// 구판↔초안 SAME_AS 는 기록만 해 두는 정보입니다. 모든 초안이 입력되기 전에는 학생 화면·전자칠판·진도에서 읽어 쓰지 않습니다.

import { NextRequest, NextResponse } from "next/server";
import { asObject, jsonError } from "@/lib/manuscriptIngestServer";
import { loadGroupQuestions, loadGroups, readIn, requireSuperAdmin, type Row } from "@/lib/edition-link/editionDb";
import { matchEditions, pairId } from "@/lib/edition-link/matchEditions";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** 이 화면이 만든 연결만 지울 수 있도록 남기는 출처 표시 */
const LINK_SOURCE = "EDITION_LINK";
const MAX_PAIRS = 100;

export async function GET(req: NextRequest) {
  const auth = await requireSuperAdmin(req);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { db } = auth.staff;
  try {
    const groups = await loadGroups(db);
    const key = String(req.nextUrl.searchParams.get("book") || "").normalize("NFC").trim();
    if (!key) {
      return NextResponse.json({
        success: true,
        books: groups.map((g) => ({ key: g.key, units: g.drafts.map((d) => d.unit).sort() })),
      });
    }
    const group = groups.find((g) => g.key === key);
    if (!group) return jsonError(404, "비교할 구판과 초안이 모두 있는 교재가 아닙니다.");

    const { old, draft, byId } = await loadGroupQuestions(db, group);
    const same = new Set<string>();
    const different = new Set<string>();
    const draftIds = Array.from(new Set(draft.map((d) => d.questionId)));
    const relations = await readIn(draftIds, (chunk) =>
      db
        .from("question_relation")
        .select("from_question_id, to_question_id")
        .eq("relation_type", "SAME_AS")
        .in("from_question_id", chunk)
    );
    for (const r of relations) same.add(pairId(String(r.from_question_id), String(r.to_question_id)));
    for (const id of draftIds) {
      const link = asObject(asObject(byId.get(id)?.raw_source_tags).edition_link);
      for (const oldId of Object.keys(asObject(link.different))) different.add(pairId(id, oldId));
    }

    return NextResponse.json({
      success: true,
      book: key,
      totals: { old: old.length, draft: draft.length },
      pairs: matchEditions(old, draft, { same, different }),
    });
  } catch (e) {
    console.error("[edition-link GET]", e);
    return jsonError(500, `문항을 불러오지 못했습니다: ${e instanceof Error ? e.message : "알 수 없는 오류"}`);
  }
}

export async function POST(req: NextRequest) {
  const auth = await requireSuperAdmin(req);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { db, name } = auth.staff;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonError(400, "JSON 본문이 필요합니다.");
  }
  const decision = String(body?.decision || "");
  const pairs: Array<{ draftId: string; oldId: string }> = (Array.isArray(body?.pairs) ? body.pairs : []).map((p: any) => ({
    draftId: String(p?.draft_id || ""),
    oldId: String(p?.old_id || ""),
  }));
  if (!["SAME", "DIFFERENT", "PENDING"].includes(decision)) return jsonError(400, "결정 값이 올바르지 않습니다.");
  if (!pairs.length || pairs.length > MAX_PAIRS) return jsonError(400, `한 번에 1~${MAX_PAIRS}건까지 저장할 수 있습니다.`);
  if (pairs.some((p) => !p.draftId || !p.oldId || p.draftId === p.oldId)) return jsonError(400, "문항 번호가 올바르지 않습니다.");

  try {
    // 보낸 번호가 정말 이 교재의 초안·구판 문항인지 확인
    const group = (await loadGroups(db)).find((g) => g.key === String(body?.book || "").normalize("NFC").trim());
    if (!group) return jsonError(404, "교재를 찾을 수 없습니다.");
    const draftBooks = new Set(group.drafts.map((d) => d.bookId));
    const placed = await readIn(Array.from(new Set(pairs.flatMap((p) => [p.draftId, p.oldId]))), (chunk) =>
      db
        .from("textbook_question")
        .select("question_id, book_id")
        .in("question_id", chunk)
        .in("book_id", [...group.oldIds, ...draftBooks])
    );
    const inDraft = new Set<string>();
    const inOld = new Set<string>();
    for (const r of placed) (draftBooks.has(String(r.book_id)) ? inDraft : inOld).add(String(r.question_id));
    if (pairs.some((p) => !inDraft.has(p.draftId) || !inOld.has(p.oldId))) {
      return jsonError(409, "교재에 없는 문항이 섞여 있습니다. 새로고침한 뒤 다시 시도하세요.");
    }

    if (decision === "SAME") {
      const { error } = await db.from("question_relation").upsert(
        pairs.map((p) => ({
          from_question_id: p.draftId,
          to_question_id: p.oldId,
          relation_type: "SAME_AS",
          source: LINK_SOURCE,
          created_by: name,
        })),
        { onConflict: "from_question_id,to_question_id,relation_type", ignoreDuplicates: true }
      );
      if (error) throw new Error(error.message);
    } else {
      for (const p of pairs) {
        const { error } = await db
          .from("question_relation")
          .delete()
          .eq("from_question_id", p.draftId)
          .eq("to_question_id", p.oldId)
          .eq("relation_type", "SAME_AS")
          .eq("source", LINK_SOURCE);
        if (error) throw new Error(error.message);
      }
    }

    // '다른 문제' 표시는 초안 문항의 태그에 적고, 다른 결정으로 바뀌면 지웁니다
    const rows = await readIn(
      pairs.map((p) => p.draftId),
      (chunk) => db.from("question_db").select("question_id, raw_source_tags").in("question_id", chunk)
    );
    const tagsById = new Map(rows.map((r) => [String(r.question_id), r.raw_source_tags]));
    for (const p of pairs) {
      const raw = tagsById.get(p.draftId);
      const tags: Row = Array.isArray(raw) ? { similar_tags: raw } : { ...asObject(raw) };
      // MAX·PRO 초안이 문항 하나를 함께 쓸 수 있으므로 구판 문항별로 따로 적습니다
      const marks: Row = { ...asObject(asObject(tags.edition_link).different) };
      if (decision === "DIFFERENT") marks[p.oldId] = { by: name, at: new Date().toISOString() };
      else if (marks[p.oldId]) delete marks[p.oldId];
      else continue;
      if (Object.keys(marks).length) tags.edition_link = { different: marks };
      else delete tags.edition_link;
      const { error } = await db.from("question_db").update({ raw_source_tags: tags }).eq("question_id", p.draftId);
      if (error) throw new Error(error.message);
      tagsById.set(p.draftId, tags);
    }
    return NextResponse.json({ success: true, saved: pairs.length });
  } catch (e) {
    console.error("[edition-link POST]", e);
    return jsonError(500, `저장하지 못했습니다: ${e instanceof Error ? e.message : "알 수 없는 오류"}`);
  }
}
