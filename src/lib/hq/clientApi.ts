// src/lib/hq/clientApi.ts
"use client";

import { supabase } from "@/lib/supabase";

const WORKSPACE_OVERRIDE_STORAGE_KEY = "hq_workspace_override";
const WORKSPACE_OVERRIDE_NAME_KEY = "hq_workspace_override_name";

export function getHqWorkspaceOverride(): {
  tenantId: string | null;
  tenantName: string | null;
} {
  if (typeof window === "undefined") {
    return { tenantId: null, tenantName: null };
  }
  try {
    const tid = sessionStorage.getItem(WORKSPACE_OVERRIDE_STORAGE_KEY)?.trim() || null;
    const tName = sessionStorage.getItem(WORKSPACE_OVERRIDE_NAME_KEY)?.trim() || null;
    return { tenantId: tid, tenantName: tName };
  } catch {
    return { tenantId: null, tenantName: null };
  }
}

export function setHqWorkspaceOverride(
  tenantId: string | null,
  tenantName?: string | null
): void {
  if (typeof window === "undefined") return;
  try {
    if (!tenantId) {
      sessionStorage.removeItem(WORKSPACE_OVERRIDE_STORAGE_KEY);
      sessionStorage.removeItem(WORKSPACE_OVERRIDE_NAME_KEY);
      document.cookie = "hq_workspace_override=; path=/; max-age=0; SameSite=Lax";
    } else {
      const clean = tenantId.trim();
      sessionStorage.setItem(WORKSPACE_OVERRIDE_STORAGE_KEY, clean);
      if (tenantName) {
        sessionStorage.setItem(WORKSPACE_OVERRIDE_NAME_KEY, tenantName.trim());
      } else {
        sessionStorage.removeItem(WORKSPACE_OVERRIDE_NAME_KEY);
      }
      document.cookie = `hq_workspace_override=${encodeURIComponent(clean)}; path=/; max-age=43200; SameSite=Lax`;
    }
  } catch {
    // ignore storage errors
  }
}

export async function getHqAuthHeaders(): Promise<Record<string, string>> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (session?.access_token) {
    headers.Authorization = `Bearer ${session.access_token}`;
  }
  const { tenantId } = getHqWorkspaceOverride();
  if (tenantId) {
    headers["x-hq-workspace-tenant"] = tenantId;
  }
  return headers;
}

export async function hqFetch<T = any>(
  url: string,
  options?: {
    method?: "GET" | "POST" | "PATCH" | "DELETE";
    body?: Record<string, unknown>;
    keepalive?: boolean;
  }
): Promise<T> {
  const headers = await getHqAuthHeaders();
  const res = await fetch(url, {
    method: options?.method || "GET",
    headers,
    cache: "no-store",
    keepalive: options?.keepalive,
    body: options?.body ? JSON.stringify(options.body) : undefined,
  });

  const json = await res
    .json()
    .catch(() => ({
      success: false,
      error: `서버 응답 파싱 실패 (${res.status})`,
    }));

  if (!res.ok || json?.success === false) {
    throw new Error(
      json?.error || `요청 처리 중 오류가 발생했습니다 (${res.status})`
    );
  }
  return json as T;
}

export function resolveStoragePublicUrl(
  path: string | null | undefined
): string | null {
  if (!path || path.trim() === "") return null;
  if (path.startsWith("http://") || path.startsWith("https://")) return path;
  const { data } = supabase.storage.from("system_images").getPublicUrl(path);
  return data.publicUrl;
}

export async function uploadHqReceiptFile(
  file: File,
  prefix = "hq_receipts"
): Promise<string> {
  const ext = (file.name.split(".").pop() || "jpg").toLowerCase();
  const safePath = `${prefix}/${Date.now()}_${Math.random()
    .toString(36)
    .slice(2, 8)}.${ext}`;
  const { error } = await supabase.storage
    .from("system_images")
    .upload(safePath, file, { upsert: true });
  if (error) throw new Error(`증빙 파일 업로드 실패: ${error.message}`);
  return safePath;
}
