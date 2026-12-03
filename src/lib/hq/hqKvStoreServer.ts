// src/lib/hq/hqKvStoreServer.ts
import type { SupabaseClient } from "@supabase/supabase-js";
import { SETTINGS_STORAGE_BUCKET } from "./companySettingsServer";
import { isMissingHqColumnError, isMissingHqTableError } from "./serverAuth";
import { resolveEffectiveKvScope } from "./tenantScopeServer";

interface HqKvEnvelope<T> {
  __hq_kv: true;
  payload: T | null;
}

type LegacyStorageReadResult<T> =
  | { status: "found"; payload: T }
  | { status: "not_found"; payload: null }
  | { status: "error"; payload: null };

export interface HqKvMutateStep<T, R> {
  nextPayload: T;
  result: R;
  skipWrite?: boolean;
}

const inFlightMigrations = new Map<string, Promise<unknown>>();
const localKeyLocks = new Map<string, Promise<void>>();
const seededSettingKeys = new Set<string>();

const RPC_RETRY_COOLDOWN_MS = 60_000;
let kvVersionColUnsupportedUntil = 0;
let casRpcUnsupportedUntil = 0;
let patchMapRpcUnsupportedUntil = 0;
let prependArrayRpcUnsupportedUntil = 0;

function isMissingRpcFunctionError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const anyErr = err as { code?: unknown; message?: unknown; details?: unknown };
  const code = String(anyErr.code || "");
  const msg = String(anyErr.message || anyErr.details || "");
  return (
    code === "PGRST202" ||
    code === "42883" ||
    /Could not find the function|function .* does not exist/i.test(msg)
  );
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 동일 Node 인스턴스 내 동시 요청을 키별로 직렬화하여 불필요한 DB CAS 충돌을 선제 제거합니다.
 * (다중 서버리스 인스턴스 간 동시성은 PostgreSQL CAS / 행 잠금 RPC가 보장합니다.)
 */
async function withLocalKeyLock<R>(
  settingKey: string,
  fn: () => Promise<R>
): Promise<R> {
  const prev = localKeyLocks.get(settingKey) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(
    () => current,
    () => current
  );
  localKeyLocks.set(settingKey, chained);

  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (localKeyLocks.get(settingKey) === chained) {
      localKeyLocks.delete(settingKey);
    }
  }
}

function isStorageNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const anyErr = err as {
    message?: unknown;
    error?: unknown;
    statusCode?: unknown;
    status?: unknown;
  };
  const msg = String(anyErr.message || anyErr.error || "").toLowerCase();
  const code = String(anyErr.statusCode ?? anyErr.status ?? "");
  return (
    code === "404" ||
    msg.includes("object not found") ||
    msg.includes("nosuchkey") ||
    msg.includes("not_found") ||
    msg.includes("the resource was not found")
  );
}

function splitStoragePath(storagePath: string): {
  folder: string;
  fileName: string;
} {
  const clean = storagePath.replace(/^\/+/, "");
  const idx = clean.lastIndexOf("/");
  if (idx === -1) {
    return { folder: "", fileName: clean };
  }
  return {
    folder: clean.slice(0, idx),
    fileName: clean.slice(idx + 1),
  };
}

async function readLegacyStorageJsonNoCache<T>(
  supabaseAdmin: SupabaseClient,
  storagePath: string
): Promise<LegacyStorageReadResult<T>> {
  try {
    const { folder, fileName } = splitStoragePath(storagePath);
    if (fileName) {
      const { data: items, error: listErr } = await supabaseAdmin.storage
        .from(SETTINGS_STORAGE_BUCKET)
        .list(folder, { search: fileName, limit: 20 });

      if (!listErr && Array.isArray(items)) {
        const exists = items.some((item) => item.name === fileName);
        if (!exists) {
          return { status: "not_found", payload: null };
        }
      }
    }

    const { data: signed, error: signErr } = await supabaseAdmin.storage
      .from(SETTINGS_STORAGE_BUCKET)
      .createSignedUrl(storagePath, 60);

    if (signErr) {
      if (isStorageNotFoundError(signErr)) {
        return { status: "not_found", payload: null };
      }
      return { status: "error", payload: null };
    }

    if (!signed?.signedUrl) {
      return { status: "not_found", payload: null };
    }

    const sep = signed.signedUrl.includes("?") ? "&" : "?";
    const res = await fetch(`${signed.signedUrl}${sep}_t=${Date.now()}`, {
      cache: "no-store",
    });

    if (res.status === 404 || res.status === 400) {
      return { status: "not_found", payload: null };
    }
    if (!res.ok) {
      return { status: "error", payload: null };
    }

    const parsed = (await res.json()) as T;
    return { status: "found", payload: parsed };
  } catch {
    return { status: "error", payload: null };
  }
}

/**
 * PostgreSQL(hq_company_settings)을 1차 원장 저장소로 사용하며,
 * 외부 분양 테넌트(EXTERNAL_HQ) 및 독립 법인 그룹의 키를 자동으로 네임스페이스 격리합니다.
 */
export async function readHqKvPayload<T>(
  supabaseAdmin: SupabaseClient,
  settingKey: string,
  legacyStoragePath?: string,
  tenantId?: string | null
): Promise<T | null> {
  const { effectiveKey, effectiveStoragePath, allowLegacyStorageSeed } =
    resolveEffectiveKvScope(settingKey, legacyStoragePath, tenantId);

  const { data, error } = await supabaseAdmin
    .from("hq_company_settings")
    .select("extra_settings")
    .eq("setting_key", effectiveKey)
    .maybeSingle();

  if (!error) {
    const raw = data?.extra_settings as HqKvEnvelope<T> | undefined;
    if (raw && raw.__hq_kv === true && raw.payload !== undefined) {
      seededSettingKeys.add(effectiveKey);
      return raw.payload;
    }

    // 외부 분양 기업은 기본 본사의 레거시 Storage JSON을 절대 상속하지 않음
    if (!allowLegacyStorageSeed || !effectiveStoragePath) {
      return null;
    }

    const existingJob = inFlightMigrations.get(effectiveKey) as
      | Promise<T | null>
      | undefined;
    if (existingJob) {
      return existingJob;
    }

    const migrationJob = (async (): Promise<T | null> => {
      const result = await readLegacyStorageJsonNoCache<T>(
        supabaseAdmin,
        effectiveStoragePath
      );

      if (result.status === "found" || result.status === "not_found") {
        if (data === null) {
          await supabaseAdmin
            .from("hq_company_settings")
            .upsert(
              {
                setting_key: effectiveKey,
                extra_settings: { __hq_kv: true, payload: result.payload },
                updated_at: new Date().toISOString(),
              },
              { onConflict: "setting_key", ignoreDuplicates: true }
            )
            .then(
              () => {
                seededSettingKeys.add(effectiveKey);
              },
              () => {}
            );
        } else {
          await supabaseAdmin
            .from("hq_company_settings")
            .update({
              extra_settings: { __hq_kv: true, payload: result.payload },
              updated_at: new Date().toISOString(),
            })
            .eq("setting_key", effectiveKey)
            .then(
              () => {
                seededSettingKeys.add(effectiveKey);
              },
              () => {}
            );
        }
      }

      return result.payload;
    })();

    inFlightMigrations.set(effectiveKey, migrationJob);
    try {
      return await migrationJob;
    } finally {
      inFlightMigrations.delete(effectiveKey);
    }
  }

  if (isMissingHqTableError(error) && effectiveStoragePath) {
    const fallback = await readLegacyStorageJsonNoCache<T>(
      supabaseAdmin,
      effectiveStoragePath
    );
    return fallback.payload;
  }

  return null;
}

export async function writeHqKvPayload<T>(
  supabaseAdmin: SupabaseClient,
  settingKey: string,
  payload: T,
  legacyStoragePath?: string,
  tenantId?: string | null
): Promise<void> {
  const { effectiveKey, effectiveStoragePath } = resolveEffectiveKvScope(
    settingKey,
    legacyStoragePath,
    tenantId
  );

  const { error } = await supabaseAdmin.from("hq_company_settings").upsert(
    {
      setting_key: effectiveKey,
      extra_settings: { __hq_kv: true, payload },
      updated_at: new Date().toISOString(),
    },
    { onConflict: "setting_key" }
  );

  if (!error) {
    seededSettingKeys.add(effectiveKey);
    return;
  }

  if (!isMissingHqTableError(error)) {
    throw new Error(`원장 저장 실패 (${effectiveKey}): ${error.message}`);
  }

  if (effectiveStoragePath) {
    const bytes = new TextEncoder().encode(JSON.stringify(payload, null, 2));
    const { error: upErr } = await supabaseAdmin.storage
      .from(SETTINGS_STORAGE_BUCKET)
      .upload(effectiveStoragePath, bytes, {
        contentType: "application/json",
        cacheControl: "0",
        upsert: true,
      });
    if (upErr) {
      throw new Error(`스토리지 원장 저장 실패: ${upErr.message}`);
    }
  }
}

interface VersionedKvReadResult<T> {
  payload: T | null;
  kvVersion: number;
  versionSupported: boolean;
  tableMissing: boolean;
}

async function readHqKvWithVersion<T>(
  supabaseAdmin: SupabaseClient,
  settingKey: string,
  legacyStoragePath?: string,
  tenantId?: string | null
): Promise<VersionedKvReadResult<T>> {
  const { effectiveKey, effectiveStoragePath, allowLegacyStorageSeed } =
    resolveEffectiveKvScope(settingKey, legacyStoragePath, tenantId);

  const now = Date.now();
  if (now >= kvVersionColUnsupportedUntil) {
    const { data, error } = await supabaseAdmin
      .from("hq_company_settings")
      .select("extra_settings, kv_version")
      .eq("setting_key", effectiveKey)
      .maybeSingle();

    if (!error) {
      if (!data) {
        if (allowLegacyStorageSeed && effectiveStoragePath) {
          const seeded = await readHqKvPayload<T>(
            supabaseAdmin,
            effectiveKey,
            effectiveStoragePath,
            tenantId
          );
          if (seeded !== null || seededSettingKeys.has(effectiveKey)) {
            const reread = await supabaseAdmin
              .from("hq_company_settings")
              .select("extra_settings, kv_version")
              .eq("setting_key", effectiveKey)
              .maybeSingle();
            if (!reread.error && reread.data) {
              const env = reread.data.extra_settings as
                | HqKvEnvelope<T>
                | undefined;
              return {
                payload:
                  env && env.__hq_kv === true && env.payload !== undefined
                    ? env.payload
                    : seeded,
                kvVersion: Number((reread.data as any).kv_version || 1),
                versionSupported: true,
                tableMissing: false,
              };
            }
          }
        }
        return {
          payload: null,
          kvVersion: 0,
          versionSupported: true,
          tableMissing: false,
        };
      }

      seededSettingKeys.add(effectiveKey);
      const raw = data.extra_settings as HqKvEnvelope<T> | undefined;
      if (raw && raw.__hq_kv === true && raw.payload !== undefined) {
        return {
          payload: raw.payload,
          kvVersion: Number((data as any).kv_version || 1),
          versionSupported: true,
          tableMissing: false,
        };
      }
      return {
        payload: null,
        kvVersion: Number((data as any).kv_version || 1),
        versionSupported: true,
        tableMissing: false,
      };
    }

    if (isMissingHqColumnError(error)) {
      kvVersionColUnsupportedUntil = now + RPC_RETRY_COOLDOWN_MS;
    } else if (isMissingHqTableError(error)) {
      const fallback = await readHqKvPayload<T>(
        supabaseAdmin,
        effectiveKey,
        effectiveStoragePath,
        tenantId
      );
      return {
        payload: fallback,
        kvVersion: 0,
        versionSupported: false,
        tableMissing: true,
      };
    }
  }

  const fallbackPayload = await readHqKvPayload<T>(
    supabaseAdmin,
    effectiveKey,
    effectiveStoragePath,
    tenantId
  );
  return {
    payload: fallbackPayload,
    kvVersion: 0,
    versionSupported: false,
    tableMissing: false,
  };
}

/**
 * 낙관적 동시성 제어(CAS: Compare-And-Swap) 기반 원자적 Read-Modify-Write 헬퍼 (멀티테넌트 격리 지원).
 */
export async function mutateHqKvPayload<T, R = void>(
  supabaseAdmin: SupabaseClient,
  settingKey: string,
  mutator: (
    current: T | null
  ) => HqKvMutateStep<T, R> | Promise<HqKvMutateStep<T, R>>,
  options?: {
    legacyStoragePath?: string;
    maxRetries?: number;
    tenantId?: string | null;
  }
): Promise<R> {
  const maxRetries = Math.max(1, options?.maxRetries ?? 8);
  const { effectiveKey, effectiveStoragePath } = resolveEffectiveKvScope(
    settingKey,
    options?.legacyStoragePath,
    options?.tenantId
  );

  return withLocalKeyLock(effectiveKey, async () => {
    const initial = await readHqKvWithVersion<T>(
      supabaseAdmin,
      effectiveKey,
      effectiveStoragePath,
      options?.tenantId
    );

    let currentPayload = initial.payload;
    let currentVersion = initial.kvVersion;
    const canUseCas =
      initial.versionSupported &&
      !initial.tableMissing &&
      Date.now() >= casRpcUnsupportedUntil;

    if (!canUseCas) {
      const step = await mutator(currentPayload);
      if (!step.skipWrite) {
        await writeHqKvPayload(
          supabaseAdmin,
          effectiveKey,
          step.nextPayload,
          effectiveStoragePath,
          options?.tenantId
        );
      }
      return step.result;
    }

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const step = await mutator(currentPayload);
      if (step.skipWrite) {
        return step.result;
      }

      const { data: casRows, error: casErr } = await supabaseAdmin.rpc(
        "hq_kv_cas_write",
        {
          p_setting_key: effectiveKey,
          p_expected_version: currentVersion,
          p_payload: step.nextPayload,
        }
      );

      if (casErr) {
        if (isMissingRpcFunctionError(casErr) || isMissingHqColumnError(casErr)) {
          casRpcUnsupportedUntil = Date.now() + RPC_RETRY_COOLDOWN_MS;
          await writeHqKvPayload(
            supabaseAdmin,
            effectiveKey,
            step.nextPayload,
            effectiveStoragePath,
            options?.tenantId
          );
          return step.result;
        }
        throw new Error(
          `원장 동시성 저장 실패 (${effectiveKey}): ${casErr.message}`
        );
      }

      const row = Array.isArray(casRows) ? casRows[0] : casRows;
      if (row?.applied === true) {
        seededSettingKeys.add(effectiveKey);
        return step.result;
      }

      currentVersion = Number(row?.current_version ?? 0);
      currentPayload = (row?.current_payload ?? null) as T | null;

      if (attempt < maxRetries - 1) {
        await sleepMs(6 + attempt * 8 + Math.floor(Math.random() * 8));
      }
    }

    const latest = await readHqKvWithVersion<T>(
      supabaseAdmin,
      effectiveKey,
      effectiveStoragePath,
      options?.tenantId
    );
    const finalStep = await mutator(latest.payload);
    if (!finalStep.skipWrite) {
      await writeHqKvPayload(
        supabaseAdmin,
        effectiveKey,
        finalStep.nextPayload,
        effectiveStoragePath,
        options?.tenantId
      );
    }
    return finalStep.result;
  });
}

async function ensureLegacySeededOnce(
  supabaseAdmin: SupabaseClient,
  settingKey: string,
  legacyStoragePath?: string,
  tenantId?: string | null
): Promise<void> {
  const { effectiveKey, effectiveStoragePath, allowLegacyStorageSeed } =
    resolveEffectiveKvScope(settingKey, legacyStoragePath, tenantId);
  if (
    !allowLegacyStorageSeed ||
    !effectiveStoragePath ||
    seededSettingKeys.has(effectiveKey)
  ) {
    return;
  }
  await readHqKvPayload(
    supabaseAdmin,
    effectiveKey,
    effectiveStoragePath,
    tenantId
  );
}

/**
 * 단일 SQL 쿼리로 JSONB 맵의 특정 키들만 원자적으로 추가·갱신·삭제합니다 (멀티테넌트 격리 지원).
 */
export async function patchHqKvMapAtomic<T = Record<string, unknown>>(
  supabaseAdmin: SupabaseClient,
  params: {
    settingKey: string;
    subKey?: string | null;
    setEntries?: Record<string, unknown>;
    deleteKeys?: string[];
    legacyStoragePath?: string;
    tenantId?: string | null;
  }
): Promise<T> {
  const {
    settingKey,
    subKey = null,
    setEntries = {},
    deleteKeys = [],
    legacyStoragePath,
    tenantId,
  } = params;

  const { effectiveKey, effectiveStoragePath } = resolveEffectiveKvScope(
    settingKey,
    legacyStoragePath,
    tenantId
  );

  await ensureLegacySeededOnce(
    supabaseAdmin,
    settingKey,
    legacyStoragePath,
    tenantId
  );

  if (Date.now() >= patchMapRpcUnsupportedUntil) {
    const { data, error } = await supabaseAdmin.rpc("hq_kv_patch_map", {
      p_setting_key: effectiveKey,
      p_sub_key: subKey,
      p_set_entries: setEntries,
      p_delete_keys: deleteKeys,
    });

    if (!error) {
      seededSettingKeys.add(effectiveKey);
      return (data ?? {}) as T;
    }

    if (isMissingRpcFunctionError(error) || isMissingHqColumnError(error)) {
      patchMapRpcUnsupportedUntil = Date.now() + RPC_RETRY_COOLDOWN_MS;
    } else if (!isMissingHqTableError(error)) {
      throw new Error(`원자적 맵 갱신 실패 (${effectiveKey}): ${error.message}`);
    }
  }

  return mutateHqKvPayload<Record<string, any>, T>(
    supabaseAdmin,
    effectiveKey,
    (cur) => {
      const root =
        cur && typeof cur === "object" && !Array.isArray(cur) ? { ...cur } : {};
      if (!subKey) {
        for (const k of deleteKeys) delete root[k];
        Object.assign(root, setEntries);
      } else {
        const prevSub =
          root[subKey] &&
          typeof root[subKey] === "object" &&
          !Array.isArray(root[subKey])
            ? { ...root[subKey] }
            : {};
        for (const k of deleteKeys) delete prevSub[k];
        Object.assign(prevSub, setEntries);
        root[subKey] = prevSub;
      }
      return { nextPayload: root, result: root as unknown as T };
    },
    { legacyStoragePath: effectiveStoragePath, tenantId }
  );
}

/**
 * 단일 SQL 쿼리로 JSONB 배열 선두에 항목 1건을 원자적으로 추가하고 최대 길이를 유지합니다 (멀티테넌트 격리 지원).
 */
export async function prependHqKvArrayAtomic<T>(
  supabaseAdmin: SupabaseClient,
  params: {
    settingKey: string;
    newItem: T;
    maxItems?: number;
    legacyStoragePath?: string;
    tenantId?: string | null;
  }
): Promise<void> {
  const {
    settingKey,
    newItem,
    maxItems = 500,
    legacyStoragePath,
    tenantId,
  } = params;

  const { effectiveKey, effectiveStoragePath } = resolveEffectiveKvScope(
    settingKey,
    legacyStoragePath,
    tenantId
  );

  await ensureLegacySeededOnce(
    supabaseAdmin,
    settingKey,
    legacyStoragePath,
    tenantId
  );

  if (Date.now() >= prependArrayRpcUnsupportedUntil) {
    const { error } = await supabaseAdmin.rpc("hq_kv_prepend_array", {
      p_setting_key: effectiveKey,
      p_new_item: newItem,
      p_max_items: maxItems,
    });

    if (!error) {
      seededSettingKeys.add(effectiveKey);
      return;
    }

    if (isMissingRpcFunctionError(error) || isMissingHqColumnError(error)) {
      prependArrayRpcUnsupportedUntil = Date.now() + RPC_RETRY_COOLDOWN_MS;
    } else if (!isMissingHqTableError(error)) {
      throw new Error(
        `원자적 배열 추가 실패 (${effectiveKey}): ${error.message}`
      );
    }
  }

  await mutateHqKvPayload<T[], void>(
    supabaseAdmin,
    effectiveKey,
    (cur) => {
      const prev = Array.isArray(cur) ? cur : [];
      const next = [newItem, ...prev].slice(0, Math.max(1, maxItems));
      return { nextPayload: next, result: undefined };
    },
    { legacyStoragePath: effectiveStoragePath, tenantId }
  );
}
