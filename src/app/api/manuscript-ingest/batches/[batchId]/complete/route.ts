// src/app/api/manuscript-ingest/batches/[batchId]/complete/route.ts
// 업로더가 파일 업로드를 끝낸 뒤 호출 → 저장소에 실제 파일이 있는지 확인하고 UPLOADED 로 전환
// (서버 작업기 ingest_worker.py 가 UPLOADED 배치를 가져가 처리합니다)

import { NextRequest, NextResponse } from "next/server";
import { MANUSCRIPT_BUCKET, verifyQuestionBankStaff } from "@/lib/questionBankStaffGuard";
import { INGEST_STORAGE_NAME, type IngestFileKind } from "@/lib/manuscriptIngestShared";
import { INGEST_UPLOAD_MENUS, asObject, jsonError, loadBatch } from "@/lib/manuscriptIngestServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ batchId: string }> }) {
  const auth = await verifyQuestionBankStaff(req, INGEST_UPLOAD_MENUS);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { db } = auth.staff;
  const { batchId } = await ctx.params;

  const { batch, error, status } = await loadBatch(db, batchId);
  if (!batch) return jsonError(status, error || "배치 없음");
  if (batch.status !== "PENDING_UPLOAD") {
    return NextResponse.json({ success: true, batch_id: batchId, status: batch.status, message: "이미 접수된 배치입니다." });
  }

  const stats = asObject(batch.stats);
  const declared = asObject(stats.files);
  const { data: objects, error: listErr } = await db.storage.from(MANUSCRIPT_BUCKET).list(batchId, { limit: 100 });
  if (listErr) return jsonError(500, `저장소 확인 실패: ${listErr.message}`);
  const byName = new Map((objects || []).map((o: any) => [String(o.name), o]));

  const missing: string[] = [];
  const sizeMismatch: string[] = [];
  for (const kind of Object.keys(declared) as IngestFileKind[]) {
    const storageName = INGEST_STORAGE_NAME[kind];
    if (!storageName) continue;
    const obj = byName.get(storageName);
    if (!obj) {
      missing.push(kind);
      continue;
    }
    const realSize = Number(obj?.metadata?.size ?? obj?.metadata?.contentLength ?? NaN);
    const wantSize = Number(asObject(declared[kind]).size);
    if (Number.isFinite(realSize) && Number.isFinite(wantSize) && realSize !== wantSize) {
      sizeMismatch.push(`${kind}(${realSize}/${wantSize})`);
    }
  }
  if (missing.length) return jsonError(409, `아직 올라오지 않은 파일이 있습니다: ${missing.join(", ")}`);
  if (sizeMismatch.length) return jsonError(409, `파일 크기가 신고한 값과 다릅니다: ${sizeMismatch.join(", ")} — 다시 업로드하세요.`);

  const { error: upErr } = await db
    .from("ingest_batch")
    .update({ status: "UPLOADED", stats: { ...stats, uploaded_at: new Date().toISOString() } })
    .eq("batch_id", batchId)
    .eq("status", "PENDING_UPLOAD");
  if (upErr) return jsonError(500, `상태 변경 실패: ${upErr.message}`);

  // 같은 교재 키의 아직 처리 전(UPLOADED) 옛 배치는 더 볼 필요가 없으므로 대체 처리
  await db
    .from("ingest_batch")
    .update({ status: "SUPERSEDED" })
    .eq("canonical_key", batch.canonical_key)
    .eq("status", "UPLOADED")
    .neq("batch_id", batchId)
    .lt("created_at", batch.created_at);

  return NextResponse.json({ success: true, batch_id: batchId, status: "UPLOADED" });
}
