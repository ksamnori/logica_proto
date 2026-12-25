// src/lib/edition-link/editionDb.ts
// 구판·초안 교재와 문항을 읽는 서버 공용 함수 (읽기 전용)

import type { NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { verifyQuestionBankStaff } from "@/lib/questionBankStaffGuard";
import { isSuperAdminId } from "@/lib/examOwnershipServer";
import { parseEditionBook, type EditionQuestion } from "@/lib/edition-link/matchEditions";

const PAGE = 1000;

export type Row = Record<string, any>;
export interface BookGroup {
  key: string;
  oldIds: string[];
  drafts: Array<{ bookId: string; unit: number }>;
}

export const clean = (v: unknown) => {
  const s = String(v ?? "").trim();
  return s.toLowerCase() === "null" ? "" : s;
};

export async function readAll(build: (from: number, to: number) => PromiseLike<{ data: any; error: any }>): Promise<Row[]> {
  const out: Row[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < PAGE) return out;
  }
}

export async function readIn(ids: string[], build: (chunk: string[]) => PromiseLike<{ data: any; error: any }>): Promise<Row[]> {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 100) chunks.push(ids.slice(i, i + 100));
  const out: Row[] = [];
  for (let i = 0; i < chunks.length; i += 4) {
    const results = await Promise.all(chunks.slice(i, i + 4).map(build));
    for (const { data, error } of results) {
      if (error) throw new Error(error.message);
      out.push(...(data || []));
    }
  }
  return out;
}

export async function loadGroups(db: SupabaseClient): Promise<BookGroup[]> {
  const books = await readAll((a, b) =>
    db
      .from("textbook")
      .select("book_id, title, book_type, edition_status")
      .like("title", "초등로지카%")
      .order("book_id")
      .range(a, b)
  );
  const map = new Map<string, BookGroup>();
  for (const b of books) {
    const name = parseEditionBook(b.title, b.book_type);
    if (!name) continue;
    const isDraft = b.edition_status === "DRAFT";
    if (isDraft !== name.unit > 0) continue;
    const g = map.get(name.key) || { key: name.key, oldIds: [], drafts: [] };
    if (isDraft) g.drafts.push({ bookId: String(b.book_id), unit: name.unit });
    else g.oldIds.push(String(b.book_id));
    map.set(name.key, g);
  }
  return Array.from(map.values())
    .filter((g) => g.oldIds.length && g.drafts.length)
    .sort((a, b) => a.key.localeCompare(b.key, "ko"));
}

export async function loadGroupQuestions(db: SupabaseClient, group: BookGroup) {
  const unitOf = new Map(group.drafts.map((d) => [d.bookId, d.unit]));
  const placements = await readAll((a, b) =>
    db
      .from("textbook_question")
      .select("tq_id, book_id, question_id, page_number, question_number, sub_num, answer")
      .in("book_id", [...group.oldIds, ...unitOf.keys()])
      .not("question_id", "is", null)
      .order("tq_id")
      .range(a, b)
  );
  const ids = Array.from(new Set(placements.map((p) => String(p.question_id))));
  const rows = await readIn(ids, (chunk) =>
    db
      .from("question_db")
      .select("question_id, sub_num, question, question_2, options, answer, image_url, image_2_url, raw_source_tags, content_locked, taxonomy_id, taxonomy_name, difficulty")
      .in("question_id", chunk)
  );
  const byId = new Map(rows.map((r) => [String(r.question_id), r]));
  const old: EditionQuestion[] = [];
  const draft: EditionQuestion[] = [];
  for (const p of placements) {
    const q = byId.get(String(p.question_id));
    if (!q) continue;
    const unit = unitOf.get(String(p.book_id)) || 0;
    (unit ? draft : old).push({
      tqId: String(p.tq_id),
      questionId: String(p.question_id),
      page: Number(p.page_number) || 0,
      number: clean(p.question_number),
      sub: Number(p.sub_num || q.sub_num) || 0,
      unit,
      text: clean(q.question),
      text2: clean(q.question_2),
      options: q.options ?? null,
      answer: clean(q.answer) || clean(p.answer),
      images: [clean(q.image_url), clean(q.image_2_url)].filter(Boolean),
    });
  }
  return { old, draft, byId };
}

export async function requireSuperAdmin(req: NextRequest) {
  const auth = await verifyQuestionBankStaff(req, []);
  if (!auth.ok) return auth;
  if (!(await isSuperAdminId(auth.staff.db, auth.staff.instructorId))) {
    return { ok: false as const, status: 403, error: "최고관리자만 이용할 수 있습니다." };
  }
  return auth;
}
