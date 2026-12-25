// src/app/api/draft-merge/route.ts
// MAX·PRO 초안의 같은 문제를 합치면 어떻게 되는지 미리보기 (최고관리자 전용, 읽기만 함)
// GET             : 양쪽 초안이 모두 있는 교재 목록
// GET ?book=2-1   : 합칠 짝과 계획

import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { asObject, jsonError } from "@/lib/manuscriptIngestServer";
import { clean, loadGroupQuestions, loadGroups, readAll, readIn, requireSuperAdmin, type Row } from "@/lib/edition-link/editionDb";
import { matchEditions } from "@/lib/edition-link/matchEditions";
import { planMerge, type MergeMeta } from "@/lib/draft-merge/planMerge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** 쌍둥이·유사 문제가 달린 문항. 한 문항에 여러 개가 달리므로 끝까지 나눠 읽습니다. */
async function loadTwinParents(db: SupabaseClient, ids: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 100) chunks.push(ids.slice(i, i + 100));
  for (let i = 0; i < chunks.length; i += 4) {
    const results = await Promise.all(
      chunks.slice(i, i + 4).map((chunk) =>
        readAll((a, b) =>
          db
            .from("question_relation")
            .select("to_question_id")
            .in("relation_type", ["TWIN_OF", "SIMILAR_TO"])
            .in("to_question_id", chunk)
            .order("relation_id")
            .range(a, b)
        )
      )
    );
    results.flat().forEach((r) => out.add(String(r.to_question_id)));
  }
  return out;
}

async function loadUsedElsewhere(db: SupabaseClient, ids: string[]): Promise<Set<string>> {
  const [drafts, placed] = await Promise.all([
    readAll((a, b) => db.from("textbook").select("book_id").eq("edition_status", "DRAFT").order("book_id").range(a, b)),
    readIn(ids, (chunk) => db.from("textbook_question").select("question_id, book_id").in("question_id", chunk)),
  ]);
  const draftIds = new Set(drafts.map((d) => String(d.book_id)));
  return new Set(placed.filter((p) => !draftIds.has(String(p.book_id))).map((p) => String(p.question_id)));
}

export async function GET(req: NextRequest) {
  const auth = await requireSuperAdmin(req);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { db } = auth.staff;
  try {
    const groups = await loadGroups(db);
    const byKey = new Map(groups.map((g) => [g.key, g]));
    const books = groups
      .filter((g) => g.key.startsWith("MAX ") && byKey.has(g.key.replace("MAX ", "PRO ")))
      .map((g) => g.key.slice(4));
    const key = String(req.nextUrl.searchParams.get("book") || "").normalize("NFC").trim();
    if (!key) return NextResponse.json({ success: true, books });
    if (!books.includes(key)) return jsonError(404, "MAX와 PRO 초안이 모두 있는 교재가 아닙니다.");

    const [max, pro] = await Promise.all([
      loadGroupQuestions(db, { ...byKey.get(`MAX ${key}`)!, oldIds: [] }),
      loadGroupQuestions(db, { ...byKey.get(`PRO ${key}`)!, oldIds: [] }),
    ]);
    const pairs = matchEditions(max.draft, pro.draft, { same: new Set(), different: new Set() });
    const separate = pairs.filter((p) => !p.sameRow);
    const ids = Array.from(new Set(separate.flatMap((p) => [p.old.questionId, p.draft.questionId])));
    const [twins, used] = await Promise.all([loadTwinParents(db, ids), loadUsedElsewhere(db, ids)]);
    const metaOf = (row: Row | undefined, id: string): MergeMeta => ({
      usedElsewhere: used.has(id) || row?.content_locked === true,
      hasTwins: twins.has(id),
      curated: asObject(asObject(row?.raw_source_tags).taxonomy_curated).curated === true,
      taxonomyId: clean(row?.taxonomy_id),
      taxonomyName: clean(row?.taxonomy_name),
      difficulty: clean(row?.difficulty),
    });
    return NextResponse.json({
      success: true,
      totals: { max: max.draft.length, pro: pro.draft.length, shared: pairs.length - separate.length },
      plans: separate.map((p) =>
        planMerge(
          p,
          metaOf(max.byId.get(p.old.questionId), p.old.questionId),
          metaOf(pro.byId.get(p.draft.questionId), p.draft.questionId)
        )
      ),
    });
  } catch (e) {
    console.error("[draft-merge GET]", e);
    return jsonError(500, `문항을 불러오지 못했습니다: ${e instanceof Error ? e.message : "알 수 없는 오류"}`);
  }
}
