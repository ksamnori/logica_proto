// src/app/api/manuscript-ingest/batches/route.ts
// GET  : 최근 업로드 배치 목록 (검수 화면)
// POST : 집필자 업로더가 새 배치를 등록 → 비공개 저장소(manuscripts-raw) 1회용 업로드 링크 발급
//        (service_role 키는 서버에만 있음. 집필자 PC에는 로그인 토큰만 존재)

import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { MANUSCRIPT_BUCKET, verifyQuestionBankStaff } from "@/lib/questionBankStaffGuard";
import {
  INGEST_FILE_KINDS,
  INGEST_MAX_FILE_BYTES,
  INGEST_STORAGE_NAME,
  isValidCanonicalKey,
  type IngestFileKind,
} from "@/lib/manuscriptIngestShared";
import {
  INGEST_UPLOAD_MENUS,
  MIGRATION_REQUIRED_MESSAGE,
  SHA256_RE,
  asObject,
  isMissingSchemaError,
  jsonError,
  sanitizeDisplayFileName,
} from "@/lib/manuscriptIngestServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LIST_STATUSES = ["PENDING_UPLOAD", "UPLOADED", "PROCESSING", "REVIEW", "APPLIED", "SUPERSEDED", "FAILED"];

export async function GET(req: NextRequest) {
  const auth = await verifyQuestionBankStaff(req, INGEST_UPLOAD_MENUS);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { db } = auth.staff;

  const url = new URL(req.url);
  const status = String(url.searchParams.get("status") || "").toUpperCase();
  const key = String(url.searchParams.get("canonical_key") || "").normalize("NFC").trim();
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 200);

  let q = db
    .from("ingest_batch")
    .select("batch_id, canonical_key, target_book_id, source_file_name, source_doc_key, uploaded_by, status, stats, error, created_at, applied_at")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (status && LIST_STATUSES.includes(status)) q = q.eq("status", status);
  if (key) q = q.eq("canonical_key", key);

  const { data, error } = await q;
  if (error) {
    return jsonError(500, isMissingSchemaError(error) ? MIGRATION_REQUIRED_MESSAGE : `배치 목록 조회 실패: ${error.message}`);
  }
  return NextResponse.json({ success: true, batches: data || [] });
}

interface FileInput {
  kind?: string;
  file_name?: string;
  size?: number;
  sha256?: string;
}

export async function POST(req: NextRequest) {
  const auth = await verifyQuestionBankStaff(req, INGEST_UPLOAD_MENUS);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { staff } = auth;
  const { db } = staff;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonError(400, "JSON 본문이 필요합니다.");
  }

  const canonicalKey = String(body?.canonical_key || "").normalize("NFC").trim();
  if (!isValidCanonicalKey(canonicalKey)) {
    return jsonError(400, `교재 키 형식이 올바르지 않습니다: '${canonicalKey}' (예: E|MAX|3-1|본책|1)`);
  }

  const rawFiles: FileInput[] = Array.isArray(body?.files) ? body.files : [];
  const files = new Map<IngestFileKind, { file_name: string; size: number; sha256: string }>();
  for (const f of rawFiles) {
    const kind = String(f?.kind || "") as IngestFileKind;
    if (!INGEST_FILE_KINDS.includes(kind)) return jsonError(400, `알 수 없는 파일 종류: ${f?.kind}`);
    if (files.has(kind)) return jsonError(400, `같은 종류(${kind}) 파일이 두 번 들어왔습니다.`);
    const size = Number(f?.size);
    if (!Number.isFinite(size) || size <= 0) return jsonError(400, `${kind} 파일 크기가 올바르지 않습니다.`);
    if (size > INGEST_MAX_FILE_BYTES) {
      return jsonError(400, `${kind} 파일이 너무 큽니다 (${Math.round(size / 1048576)}MB, 최대 ${INGEST_MAX_FILE_BYTES / 1048576}MB).`);
    }
    const sha = String(f?.sha256 || "").toLowerCase();
    if (!SHA256_RE.test(sha)) return jsonError(400, `${kind} 파일의 sha256 값이 올바르지 않습니다.`);
    files.set(kind, { file_name: sanitizeDisplayFileName(f?.file_name), size, sha256: sha });
  }
  if (!files.has("pdf")) {
    return jsonError(400, "PDF 파일(_extract.pdf 또는 원본 .pdf)은 반드시 포함되어야 합니다.");
  }

  // 같은 교재 키의 최근 배치와 파일 해시가 완전히 같으면 새로 만들지 않는다 (중복 업로드 방지)
  const hasCoords = files.has("coords");
  const coordsSha = hasCoords ? files.get("coords")!.sha256 : null;
  const pdfSha = files.get("pdf")!.sha256;
  const { data: recent, error: recentErr } = await db
    .from("ingest_batch")
    .select("batch_id, status, stats, created_at")
    .eq("canonical_key", canonicalKey)
    .not("status", "in", "(FAILED,SUPERSEDED)")
    .order("created_at", { ascending: false })
    .limit(5);
  if (recentErr) {
    return jsonError(500, isMissingSchemaError(recentErr) ? MIGRATION_REQUIRED_MESSAGE : `기존 배치 조회 실패: ${recentErr.message}`);
  }
  const force = body?.force === true;
  if (!force) {
    for (const b of recent || []) {
      const st = asObject(b.stats);
      const f = asObject(st.files);
      const prevCoordsSha = asObject(f.coords).sha256 || null;
      const sameCoords = hasCoords ? prevCoordsSha === coordsSha : !prevCoordsSha;
      const samePdf = asObject(f.pdf).sha256 === pdfSha;
      if (sameCoords && samePdf && b.status !== "PENDING_UPLOAD") {
        return NextResponse.json({
          success: true,
          duplicate: true,
          batch_id: b.batch_id,
          status: b.status,
          message: "같은 내용의 원고가 이미 올라가 있습니다. (새 배치를 만들지 않았습니다)",
        });
      }
    }
  }

  const batchId = randomUUID();
  const filesStat: Record<string, any> = {};
  for (const [kind, info] of files) {
    filesStat[kind] = { ...info, storage_path: `${batchId}/${INGEST_STORAGE_NAME[kind]}` };
  }
  const primaryFile = (files.get("coords") || files.get("pdf"))!;

  const { error: insErr } = await db.from("ingest_batch").insert({
    batch_id: batchId,
    canonical_key: canonicalKey,
    source_file_name: sanitizeDisplayFileName(body?.source_file_name || primaryFile.file_name),
    source_doc_key: body?.source_doc_key ? sanitizeDisplayFileName(body.source_doc_key, 160) : null,
    uploaded_by: `${staff.name} (${staff.instructorId.slice(0, 8)})`,
    storage_prefix: batchId,
    status: "PENDING_UPLOAD",
    stats: {
      files: filesStat,
      ingest_mode: hasCoords ? "COORDS_HYBRID" : "PDF_ONLY_OCR",
      client: sanitizeDisplayFileName(body?.client || "", 60),
    },
  });
  if (insErr) {
    return jsonError(500, isMissingSchemaError(insErr) ? MIGRATION_REQUIRED_MESSAGE : `배치 등록 실패: ${insErr.message}`);
  }

  const uploads: Array<{ kind: string; path: string; signed_url: string; token: string }> = [];
  for (const kind of files.keys()) {
    const path = `${batchId}/${INGEST_STORAGE_NAME[kind]}`;
    const { data: signed, error: signErr } = await db.storage.from(MANUSCRIPT_BUCKET).createSignedUploadUrl(path);
    if (signErr || !signed) {
      await db.from("ingest_batch").update({ status: "FAILED", error: `업로드 링크 발급 실패: ${signErr?.message}` }).eq("batch_id", batchId);
      return jsonError(500, `업로드 링크 발급 실패(${kind}): ${signErr?.message || "알 수 없음"} — 저장소 '${MANUSCRIPT_BUCKET}' 버킷이 있는지 확인하세요.`);
    }
    uploads.push({ kind, path, signed_url: signed.signedUrl, token: signed.token });
  }

  return NextResponse.json({ success: true, duplicate: false, batch_id: batchId, uploads });
}
