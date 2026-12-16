// src/lib/supabaseEnvSanitizer.ts
// Windows/OS 사용자 환경변수에 한글 자리표시자(예: "여기에_서비스롤_키_입력")가 남아 있을 때
// Next.js(@next/env)가 OS 환경변수를 .env.local보다 우선 적용하면서
// undici Headers.set ByteString TypeError 및 @supabase/postgrest-js 7초(1s+2s+4s) 재시도 지연을 유발하는 문제를 방지합니다.

import fs from "node:fs";
import path from "node:path";

const VISIBLE_ASCII_RE = /^[\x21-\x7E]+$/;
const PLACEHOLDER_TOKEN_RE =
  /^(?:your[-_]|placeholder|example|replace[-_]|change[-_]|<.+>)/i;
const NEW_SB_KEY_RE = /^sb_(?:secret|publishable|temp)_[A-Za-z0-9_-]{16,}$/;

let cachedDotEnv: Record<string, string> | null = null;
let cachedDotEnvMtimeKey = "";
let loggedServiceKeyRecovery = false;

export function isValidSupabaseApiKey(raw: string | undefined | null): boolean {
  const s = String(raw || "").trim();
  if (s.length < 30) return false;
  if (!VISIBLE_ASCII_RE.test(s)) return false;
  if (PLACEHOLDER_TOKEN_RE.test(s)) return false;
  if (s.startsWith("eyJ") && s.split(".").length === 3) return true;
  if (NEW_SB_KEY_RE.test(s)) return true;
  return false;
}

export function isValidSupabaseHttpUrl(
  raw: string | undefined | null
): boolean {
  const s = String(raw || "").trim();
  if (!/^https?:\/\/[\x21-\x7E]+$/i.test(s)) return false;
  if (/(?:your-project|<|>|example\.com)/i.test(s)) return false;
  try {
    const u = new URL(s);
    return Boolean(u.hostname);
  } catch {
    return false;
  }
}

function parseDotEnvContent(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const clean = content.replace(/^\uFEFF/, "");
  for (const rawLine of clean.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) {
      line = line.slice("export ".length).trim();
    }
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      const hashIdx = val.indexOf(" #");
      if (hashIdx >= 0) {
        val = val.slice(0, hashIdx).trim();
      }
    }
    if (!(key in out)) {
      out[key] = val;
    }
  }
  return out;
}

function loadDotEnvFallbackOnce(): Record<string, string> {
  const merged: Record<string, string> = {};
  try {
    const cwd = process.cwd();
    const nodeEnv = (process.env.NODE_ENV || "development").trim();
    const candidates = [
      `.env.${nodeEnv}.local`,
      ...(nodeEnv === "test" ? [] : [".env.local"]),
      `.env.${nodeEnv}`,
      ".env",
    ];
    const existing: Array<{ fullPath: string; mtimeMs: number }> = [];
    for (const rel of candidates) {
      const fullPath = path.join(cwd, rel);
      if (!fs.existsSync(fullPath)) continue;
      existing.push({ fullPath, mtimeMs: fs.statSync(fullPath).mtimeMs });
    }
    const mtimeKey = existing.map((e) => `${e.fullPath}:${e.mtimeMs}`).join("|");
    if (cachedDotEnv && cachedDotEnvMtimeKey === mtimeKey) {
      return cachedDotEnv;
    }
    for (const { fullPath } of existing) {
      const parsed = parseDotEnvContent(fs.readFileSync(fullPath, "utf8"));
      for (const [k, v] of Object.entries(parsed)) {
        if (!(k in merged)) {
          merged[k] = v;
        }
      }
    }
    cachedDotEnvMtimeKey = mtimeKey;
  } catch {
    // 파일 시스템 접근 불가 환경 무시
  }
  cachedDotEnv = merged;
  return merged;
}

export function readDotEnvFallbackValue(key: string): string {
  if (typeof window !== "undefined") return "";
  const map = loadDotEnvFallbackOnce();
  return String(map[key] || "").trim();
}

export function ensureCleanSupabaseServerEnv(): void {
  if (typeof window !== "undefined") return;

  // 1. SUPABASE_SERVICE_ROLE_KEY 검증 및 복구
  const currentServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!isValidSupabaseApiKey(currentServiceKey)) {
    const dotEnv = loadDotEnvFallbackOnce();
    const fileServiceKey = dotEnv.SUPABASE_SERVICE_ROLE_KEY;
    if (isValidSupabaseApiKey(fileServiceKey)) {
      process.env.SUPABASE_SERVICE_ROLE_KEY = fileServiceKey.trim();
      if (!loggedServiceKeyRecovery) {
        loggedServiceKeyRecovery = true;
        console.warn(
          "[supabaseEnvSanitizer] OS 환경변수 SUPABASE_SERVICE_ROLE_KEY가 유효하지 않아 .env.local 값으로 자동 복구했습니다."
        );
      }
    } else if (
      currentServiceKey &&
      !VISIBLE_ASCII_RE.test(currentServiceKey.trim())
    ) {
      // ByteString TypeError 및 7초 재시도 루프 방지를 위해 비-ASCII 자리표시자는 비움
      process.env.SUPABASE_SERVICE_ROLE_KEY = "";
    }
  }

  // 2. NEXT_PUBLIC_SUPABASE_ANON_KEY / SUPABASE_ANON_KEY 검증 및 복구
  const currentAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!isValidSupabaseApiKey(currentAnonKey)) {
    const dotEnv = loadDotEnvFallbackOnce();
    const fileAnon =
      dotEnv.NEXT_PUBLIC_SUPABASE_ANON_KEY || dotEnv.SUPABASE_ANON_KEY;
    if (isValidSupabaseApiKey(fileAnon)) {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = fileAnon.trim();
    } else if (
      currentAnonKey &&
      !VISIBLE_ASCII_RE.test(currentAnonKey.trim())
    ) {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "";
    }
  }

  // 3. NEXT_PUBLIC_SUPABASE_URL / SUPABASE_URL 검증 및 복구
  const currentUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!isValidSupabaseHttpUrl(currentUrl)) {
    const dotEnv = loadDotEnvFallbackOnce();
    const fileUrl = dotEnv.NEXT_PUBLIC_SUPABASE_URL || dotEnv.SUPABASE_URL;
    if (isValidSupabaseHttpUrl(fileUrl)) {
      process.env.NEXT_PUBLIC_SUPABASE_URL = fileUrl.trim();
    } else if (isValidSupabaseHttpUrl(process.env.SUPABASE_URL)) {
      process.env.NEXT_PUBLIC_SUPABASE_URL = String(
        process.env.SUPABASE_URL
      ).trim();
    }
  }
}

export function getCleanSupabaseUrl(): string {
  ensureCleanSupabaseServerEnv();
  return (
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.SUPABASE_URL ||
    ""
  ).trim();
}

export function getCleanSupabaseAnonKey(): string {
  ensureCleanSupabaseServerEnv();
  return (
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    ""
  ).trim();
}

export function getCleanSupabaseServiceRoleKey(): string {
  ensureCleanSupabaseServerEnv();
  return (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
}
