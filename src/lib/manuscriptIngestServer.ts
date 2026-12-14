// src/lib/manuscriptIngestServer.ts
// 집필 원고 업로드/검수/반영 API 공용 서버 유틸 (service_role 전용)

import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";

/** 원고 업로드·검수 API를 쓸 수 있는 메뉴 권한 (하나라도 있으면 허용, SUPER_ADMIN/HQ 항상 허용) */
export const INGEST_UPLOAD_MENUS = ["/manuscript-review", "/qdb-upload", "/book-upload", "action_upload_manuscript"];
/** 검수 결정·반영은 더 좁게 */
export const INGEST_REVIEW_MENUS = ["/manuscript-review", "/qdb-upload"];

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SHA256_RE = /^[0-9a-f]{64}$/i;

export function jsonError(status: number, error: string, extra?: Record<string, unknown>) {
  return NextResponse.json({ success: false, error, ...(extra || {}) }, { status });
}

/** 테이블/컬럼이 아직 없는 DB(마이그레이션 전)에서 난 오류인지 */
export function isMissingSchemaError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || "");
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    /does not exist|could not find the table|schema cache/i.test(msg)
  );
}

export const MIGRATION_REQUIRED_MESSAGE =
  "DB에 판본·업로드 대기실 마이그레이션(20261211120000_edition_lock_relation_ingest_v3.sql)이 아직 적용되지 않았습니다.";

export async function loadBatch(db: SupabaseClient, batchId: string) {
  if (!UUID_RE.test(batchId)) return { batch: null, error: "잘못된 배치 ID입니다.", status: 400 };
  const { data, error } = await db.from("ingest_batch").select("*").eq("batch_id", batchId).maybeSingle();
  if (error) {
    return {
      batch: null,
      error: isMissingSchemaError(error) ? MIGRATION_REQUIRED_MESSAGE : `배치 조회 실패: ${error.message}`,
      status: 500,
    };
  }
  if (!data) return { batch: null, error: "배치를 찾을 수 없습니다.", status: 404 };
  return { batch: data as Record<string, any>, error: null, status: 200 };
}

export function asObject(v: unknown): Record<string, any> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, any>;
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v);
      if (p && typeof p === "object" && !Array.isArray(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return {};
}

/** 파일명은 DB 기록용으로만 사용 (경로 구분자/제어문자 제거) */
export function sanitizeDisplayFileName(name: unknown, maxLen = 200): string {
  return String(name || "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f\\/]/g, "_")
    .trim()
    .slice(0, maxLen);
}
