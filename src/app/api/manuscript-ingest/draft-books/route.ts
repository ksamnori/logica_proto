// src/app/api/manuscript-ingest/draft-books/route.ts
// GET  ?canonical_key=E|MAX|3-1|본책|1 : 같은 교재 키의 판본 목록 (초안/출간/보관)
// POST {canonical_key, title?, edition_code?, book_type?} : 반영 대상 초안(DRAFT) 교재 생성
//      (같은 키의 DRAFT 가 이미 있으면 새로 만들지 않고 그것을 돌려줌)

import { NextRequest, NextResponse } from "next/server";
import { verifyQuestionBankStaff } from "@/lib/questionBankStaffGuard";
import { describeCanonicalKey, isValidCanonicalKey } from "@/lib/manuscriptIngestShared";
import {
  INGEST_REVIEW_MENUS,
  MIGRATION_REQUIRED_MESSAGE,
  isMissingSchemaError,
  jsonError,
  sanitizeDisplayFileName,
} from "@/lib/manuscriptIngestServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BOOK_COLS = "book_id, title, book_type, edition_code, edition_status, canonical_key, root_book_id, is_archived, created_at";

export async function GET(req: NextRequest) {
  const auth = await verifyQuestionBankStaff(req, INGEST_REVIEW_MENUS);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { db } = auth.staff;

  const key = String(new URL(req.url).searchParams.get("canonical_key") || "").normalize("NFC").trim();
  if (!isValidCanonicalKey(key)) return jsonError(400, "canonical_key 형식이 올바르지 않습니다.");

  const { data, error } = await db.from("textbook").select(BOOK_COLS).eq("canonical_key", key).order("created_at", { ascending: false });
  if (error) return jsonError(500, isMissingSchemaError(error) ? MIGRATION_REQUIRED_MESSAGE : error.message);
  return NextResponse.json({ success: true, books: data || [], suggested_title: describeCanonicalKey(key) });
}

export async function POST(req: NextRequest) {
  const auth = await verifyQuestionBankStaff(req, INGEST_REVIEW_MENUS);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { db } = auth.staff;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonError(400, "JSON 본문이 필요합니다.");
  }
  const key = String(body?.canonical_key || "").normalize("NFC").trim();
  if (!isValidCanonicalKey(key)) return jsonError(400, "canonical_key 형식이 올바르지 않습니다.");

  const { data: existing, error: exErr } = await db
    .from("textbook")
    .select(BOOK_COLS)
    .eq("canonical_key", key)
    .order("created_at", { ascending: false });
  if (exErr) return jsonError(500, isMissingSchemaError(exErr) ? MIGRATION_REQUIRED_MESSAGE : exErr.message);

  const draft = (existing || []).find((b: any) => b.edition_status === "DRAFT");
  if (draft) return NextResponse.json({ success: true, created: false, book: draft });

  const published = (existing || []).find((b: any) => b.edition_status === "PUBLISHED");
  const editionCode =
    sanitizeDisplayFileName(body?.edition_code, 40) ||
    new Date().toISOString().slice(2, 10).replace(/-/g, ""); // 예: 261211
  const title = sanitizeDisplayFileName(body?.title, 120) || `${describeCanonicalKey(key)} (${editionCode} 개정 초안)`;
  const bookType = sanitizeDisplayFileName(body?.book_type, 20) || "주교재";

  const { data: created, error: insErr } = await db
    .from("textbook")
    .insert({
      title,
      book_type: bookType,
      target_sessions: 12,
      tenant_id: null,
      edition_code: editionCode,
      edition_status: "DRAFT",
      canonical_key: key,
      root_book_id: published ? (published.root_book_id || published.book_id) : null,
      is_archived: false,
    })
    .select(BOOK_COLS)
    .single();
  if (insErr) return jsonError(500, isMissingSchemaError(insErr) ? MIGRATION_REQUIRED_MESSAGE : `초안 교재 생성 실패: ${insErr.message}`);

  return NextResponse.json({ success: true, created: true, book: created });
}
