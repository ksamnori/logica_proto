// src/lib/manuscriptSeparateServer.ts
// 원고 대기실의 매칭 결과가 다른 교재 문항을 가리키면 '비교 문항'으로만 남겨, 교재끼리 문항이 합쳐지지 않게 합니다.
// (service_role 전용, 규칙 설명은 manuscriptIngestShared.ts)

import type { SupabaseClient } from "@supabase/supabase-js";
import { asObject } from "@/lib/manuscriptIngestServer";
import { differsFromMatch, matchCandidates } from "@/lib/manuscriptIngestShared";

const RELATION_SOURCE = "MANUSCRIPT_REVIEW";

async function selectIn(db: SupabaseClient, table: string, cols: string, col: string, ids: Iterable<string>) {
  const list = Array.from(new Set(ids));
  const out: any[] = [];
  for (let i = 0; i < list.length; i += 80) {
    const { data, error } = await db.from(table).select(cols).in(col, list.slice(i, i + 80)).limit(1000);
    if (error) throw new Error(`${table} 조회 실패: ${error.message}`);
    out.push(...(data || []));
  }
  return out;
}

/**
 * 검수 대기 중인 문항을 모두 '새 문항으로 등록'으로 정한다. 여러 번 불러도 결과는 같다.
 *  - 다른 교재에 같은 문제가 있으면 합치지 않고 '같은 문제' 연결 표시만 남긴다.
 *  - 같은 초안의 원고를 다시 올린 경우에만 그 초안이 이미 가진 문항을 찾아 갱신 대상으로 유지한다.
 *  - 감사 오류가 있는 문항은 사람이 확인하도록 '결정 필요'로 남긴다.
 * 실패하면 예외를 던진다.
 */
export async function decideAllAsNew(
  db: SupabaseClient,
  batch: Record<string, any>,
  targetBookId?: string | null
): Promise<number> {
  const applied = batch.status === "APPLIED";
  if (batch.status !== "REVIEW" && !applied) return 0;

  let stagingQuery = db
    .from("question_ingest_staging")
    .select("staging_id, placement_key, decision, matched_question_id, audit_flags")
    .eq("batch_id", batch.batch_id);
  // 반영이 끝난 배치에서는 반영 때 제외했던 문항만 해당 (나머지는 이미 자기 문항)
  stagingQuery = applied
    ? stagingQuery.eq("decision", "SKIP").not("matched_question_id", "is", null)
    : stagingQuery.or("matched_question_id.not.is.null,decision.in.(PENDING,CREATE_REVISION)");
  const { data: staged, error: stagedErr } = await stagingQuery.order("staging_id", { ascending: true });
  if (stagedErr) throw new Error(`대기실 문항 조회 실패: ${stagedErr.message}`);
  const rows = (staged || []).filter((r: any) => !applied || !asObject(r.audit_flags).cut_backup_tq);
  if (!rows.length) return 0;

  const targetId = String(targetBookId || batch.target_book_id || "").trim();
  const bookQuery = db.from("textbook").select("book_id, title").eq("edition_status", "DRAFT");
  const { data: books, error: bookErr } = await (targetId
    ? bookQuery.eq("book_id", targetId)
    : bookQuery.eq("canonical_key", batch.canonical_key));
  if (bookErr) throw new Error(`교재 조회 실패: ${bookErr.message}`);
  if (applied && !books?.length) return 0;
  const targetIds = new Set((books || []).map((b: any) => String(b.book_id)));
  const targetTitles = new Set((books || []).map((b: any) => String(b.title || "").trim()).filter(Boolean));

  const matchedIds: string[] = rows.map((r: any) => String(r.matched_question_id || "")).filter(Boolean);
  const sameAs = new Map<string, string[]>();
  if (targetIds.size) {
    for (const col of ["from_question_id", "to_question_id"]) {
      const rels = await selectIn(db, "question_relation", "from_question_id, to_question_id, relation_type", col, matchedIds);
      for (const rel of rels.filter((x) => x.relation_type === "SAME_AS")) {
        const other = col === "from_question_id" ? rel.to_question_id : rel.from_question_id;
        sameAs.set(String(rel[col]), [...(sameAs.get(String(rel[col])) || []), String(other)]);
      }
    }
  }

  const alternatives = (r: any): string[] => [
    ...matchCandidates(r.audit_flags).map((c) => String(c.question_id)).filter((id) => !differsFromMatch(r.audit_flags, id)),
    ...(sameAs.get(String(r.matched_question_id)) || []),
  ];
  const own = new Set<string>();
  const placementKeys = new Map<string, Set<string>>();
  if (targetIds.size) {
    const ids = new Set([...matchedIds, ...rows.flatMap(alternatives)]);
    const placements = await selectIn(db, "textbook_question", "question_id, book_id, placement_key", "question_id", ids);
    const questions = await selectIn(db, "question_db", "question_id, book_name", "question_id", ids);
    const booksOf = new Map<string, string[]>();
    for (const p of placements) {
      const id = String(p.question_id);
      booksOf.set(id, [...(booksOf.get(id) || []), String(p.book_id)]);
      placementKeys.set(id, (placementKeys.get(id) || new Set<string>()).add(String(p.placement_key)));
    }
    for (const q of questions) {
      const id = String(q.question_id);
      const used = booksOf.get(id) || [];
      const isOwn = used.length ? used.every((b) => targetIds.has(b)) : targetTitles.has(String(q.book_name || "").trim());
      if (isOwn) own.add(id);
    }
  }

  const claimed = new Set(matchedIds.filter((id) => own.has(id)));
  const updates: Array<{ row: any; patch: Record<string, any> }> = [];
  for (const row of rows as any[]) {
    const matched = String(row.matched_question_id || "");
    const flags = asObject(row.audit_flags);
    const undecided = row.decision === "PENDING" && !(Array.isArray(flags.audit_errors) && flags.audit_errors.length > 0);
    if (own.has(matched)) {
      if (undecided) updates.push({ row, patch: { decision: "LINK_EXISTING" } });
      continue;
    }

    if (matched && (row.decision === "LINK_EXISTING" || row.decision === "PENDING")) {
      const options = Array.from(new Set(alternatives(row))).filter((id) => own.has(id) && !claimed.has(id));
      const mine =
        options.find((id) => placementKeys.get(id)?.has(String(row.placement_key))) || (options.length === 1 ? options[0] : null);
      if (mine) {
        claimed.add(mine);
        updates.push({
          row,
          patch: {
            matched_question_id: mine,
            audit_flags: { ...flags, relinked_from: matched },
            ...(undecided ? { decision: "LINK_EXISTING" } : {}),
          },
        });
        continue;
      }
    }
    const compareId = matched || String(flags.compare_question_id || "");
    const saysSame =
      row.decision === "LINK_EXISTING" ||
      flags.link_same_question === true ||
      (undecided && flags.suggested_decision === "LINK_EXISTING");
    const toNew = undecided || row.decision === "LINK_EXISTING" || row.decision === "CREATE_REVISION";
    if (!matched && !toNew) continue;
    updates.push({
      row,
      patch: {
        matched_question_id: null,
        ...(compareId
          ? {
              audit_flags: {
                ...flags,
                compare_question_id: compareId,
                link_same_question: saysSame && !differsFromMatch(flags, compareId),
              },
            }
          : {}),
        ...(toNew ? { decision: "CREATE_NEW" } : {}),
      },
    });
  }

  for (let i = 0; i < updates.length; i += 10) {
    const results = await Promise.all(
      updates.slice(i, i + 10).map(({ row, patch }) => {
        const query = db.from("question_ingest_staging").update(patch).eq("staging_id", row.staging_id).eq("decision", row.decision);
        return row.matched_question_id
          ? query.eq("matched_question_id", row.matched_question_id)
          : query.is("matched_question_id", null);
      })
    );
    const failed = results.find((r) => r.error);
    if (failed?.error) throw new Error(`대기실 연결 정리 실패: ${failed.error.message}`);
  }
  return updates.length;
}

/** 비교 문항에서 새 문항으로 물려받을 칸 (원고에 값이 없을 때만) */
const INHERIT_FIELDS = [
  "question_2", "options",
  "step_1_concept", "step_2_approach", "step_3_process", "step_4_conclusion", "explanation", "solution",
  "answer_image_url", "answer_image_box", "answer_image_type", "answer_image_2_url",
  "sub_taxonomy_id", "sub_taxonomy_name", "thk_taxonomy_id", "thk_taxonomy_name",
  "cognitive_level", "target_grade_code", "difficulty", "visual_desc", "tutor_hints",
] as const;
const TAXONOMY_FIELDS = ["taxonomy_id", "taxonomy_name", "item_id", "classification_status"] as const;
const ANSWER_FIELDS = [
  "answer", "official_answer", "ai_answer", "answer_source",
  "answer_verification_status", "answer_verification_note", "answer_verified_at", "answer_verified_by",
] as const;

const isBlank = (v: unknown) =>
  v === null || v === undefined || (typeof v === "string" && !v.trim()) || (Array.isArray(v) && v.length === 0);

/** 같은 문제로 연결하는 새 문항의 빈 정답·풀이·분류를 비교 문항 값으로 채운다 (그림은 물려받지 않는다) */
export function inheritFromSameQuestion(row: Record<string, any>, same: Record<string, any>) {
  const copy = (keys: readonly string[]) => {
    for (const k of keys) if (!isBlank(same[k])) row[k] = same[k];
  };
  if (isBlank(row.taxonomy_id)) copy(TAXONOMY_FIELDS);
  if (isBlank(row.answer)) copy(ANSWER_FIELDS);
  copy(INHERIT_FIELDS.filter((k) => isBlank(row[k])));
}

/** 새 문항을 비교 문항과 '같은 문제'로 연결하고, 비교 문항의 쌍둥이·유사 문제를 새 문항에서도 쓰게 한다 */
export async function linkSameQuestion(
  db: SupabaseClient,
  newId: string,
  sameId: string,
  createdBy: string | null | undefined,
  note: string
): Promise<string | null> {
  const { data: twins, error } = await db
    .from("question_relation")
    .select("from_question_id, relation_type, source")
    .eq("to_question_id", sameId)
    .in("relation_type", ["TWIN_OF", "SIMILAR_TO"]);
  const relation = (from: string, to: string, type: string) => ({
    from_question_id: from, to_question_id: to, relation_type: type, source: RELATION_SOURCE, note, created_by: createdBy,
  });
  const { error: saveErr } = await db.from("question_relation").upsert(
    [
      relation(newId, sameId, "SAME_AS"),
      ...(twins || [])
        .filter((t: any) => t.source !== "LEGACY_BACKFILL")
        .map((t: any) => relation(String(t.from_question_id), newId, String(t.relation_type))),
    ],
    { onConflict: "from_question_id,to_question_id,relation_type", ignoreDuplicates: true }
  );
  return saveErr?.message || error?.message || null;
}
