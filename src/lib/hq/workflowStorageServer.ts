// src/lib/hq/workflowStorageServer.ts
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  readCompanySettingsServer,
  SETTINGS_STORAGE_BUCKET,
  SETTINGS_STORAGE_FALLBACK_PATH,
} from "./companySettingsServer";
import {
  DEFAULT_WORKFLOW_CATEGORIES,
  DEFAULT_WORKFLOW_FORMS,
  mergeFormsWithPolicies,
  sanitizeLegacyFormPlaceholders,
} from "./defaultWorkflowForms";
import {
  mutateHqKvPayload,
  readHqKvPayload,
  writeHqKvPayload,
} from "./hqKvStoreServer";
import { isMissingHqTableError } from "./serverAuth";
import {
  getActiveHqWorkspaceTenantId,
  PRIMARY_HQ_TENANT_ID,
  scopedHqSettingKey,
  scopedHqStoragePath,
} from "./tenantScopeServer";
import type {
  HqApprovalPolicyItem,
  HqCompanySettings,
  HqWorkflowDocMeta,
  HqWorkflowFormDef,
  HqWorkflowNotificationItem,
  HqWorkflowSavedView,
} from "./types";

export const WORKFLOW_FORMS_STORAGE_PATH = "hq_system_config/workflow_forms.json";
export const WORKFLOW_META_STORAGE_PATH = "hq_system_config/workflow_meta.json";

export interface StoredWorkflowFormsPayload {
  categories: string[];
  forms: HqWorkflowFormDef[];
  deletedFormIds?: string[];
}

export interface StoredWorkflowMetaPayload {
  docMetaById: Record<string, HqWorkflowDocMeta>;
  starredByUser: Record<string, string[]>;
  savedViewsByUser: Record<string, HqWorkflowSavedView[]>;
  notificationsByUser: Record<string, HqWorkflowNotificationItem[]>;
}

export async function readWorkflowFormsPayload(
  supabaseAdmin: SupabaseClient
): Promise<StoredWorkflowFormsPayload> {
  const { settings } = await readCompanySettingsServer(supabaseAdmin);
  const workflowPolicies = (settings.extra_settings?.approval_policies || []).filter(
    (p) => p.category === "workflow"
  );

  try {
    const parsed = await readHqKvPayload<Partial<StoredWorkflowFormsPayload>>(
      supabaseAdmin,
      "WORKFLOW_FORMS",
      WORKFLOW_FORMS_STORAGE_PATH
    );
    if (parsed) {
      const deletedSet = new Set<string>(
        Array.isArray(parsed.deletedFormIds) ? parsed.deletedFormIds : []
      );
      const savedForms: HqWorkflowFormDef[] = Array.isArray(parsed.forms)
        ? parsed.forms.map((f) => {
            if (
              f &&
              !f._attachment_optional_v2 &&
              f.attachment_mode === "REQUIRED" &&
              (f.id === "wf-expense-post" ||
                String(f.title || "").includes("지출결의서(사후)") ||
                String(f.title || "").includes("지출품의서(사후)"))
            ) {
              return {
                ...f,
                attachment_mode: "OPTIONAL" as const,
                _attachment_optional_v2: true,
              };
            }
            return f;
          })
        : DEFAULT_WORKFLOW_FORMS;
      const merged = mergeFormsWithPolicies(
        savedForms.map(sanitizeLegacyFormPlaceholders),
        workflowPolicies.filter((p) => !deletedSet.has(p.id))
      ).filter((f) => !deletedSet.has(f.id));

      return {
        categories:
          Array.isArray(parsed.categories) && parsed.categories.length > 0
            ? parsed.categories
            : DEFAULT_WORKFLOW_CATEGORIES,
        forms: merged,
        deletedFormIds: Array.from(deletedSet),
      };
    }
  } catch {
    // fallback to seed + company policies
  }

  return {
    categories: DEFAULT_WORKFLOW_CATEGORIES,
    forms: mergeFormsWithPolicies(DEFAULT_WORKFLOW_FORMS, workflowPolicies),
    deletedFormIds: [],
  };
}

export async function writeWorkflowFormsPayload(
  supabaseAdmin: SupabaseClient,
  payload: StoredWorkflowFormsPayload
): Promise<void> {
  await writeHqKvPayload(
    supabaseAdmin,
    "WORKFLOW_FORMS",
    payload,
    WORKFLOW_FORMS_STORAGE_PATH
  );
}

export async function syncWorkflowFormsToCompanySettings(
  supabaseAdmin: SupabaseClient,
  forms: HqWorkflowFormDef[],
  actorLabel: string
): Promise<HqCompanySettings> {
  const { settings: current, usingFallback } =
    await readCompanySettingsServer(supabaseAdmin);
  const nowIso = new Date().toISOString();

  const nonWorkflowPolicies = (
    current.extra_settings?.approval_policies || []
  ).filter((p) => p.category !== "workflow");

  const syncedWorkflowPolicies: HqApprovalPolicyItem[] = forms.map((f) => ({
    id: f.id,
    category: "workflow",
    title: f.title,
    description: f.description || undefined,
    icon: f.icon || "📋",
    allow_edit: f.allow_edit,
    per_requester: f.per_requester,
    cc_list: f.cc_list || [],
    steps: f.steps || [],
    requester_rules: f.requester_rules,
    mapped_doc_type: f.mapped_doc_type || "GENERAL",
    auto_delegation: f.auto_delegation,
  }));

  const nextSettings: HqCompanySettings = {
    ...current,
    extra_settings: {
      ...current.extra_settings,
      approval_policies: [...syncedWorkflowPolicies, ...nonWorkflowPolicies],
    },
    updated_by: actorLabel,
    updated_at: nowIso,
  };

  const effectiveTid = getActiveHqWorkspaceTenantId() || PRIMARY_HQ_TENANT_ID;
  const mainSettingKey = scopedHqSettingKey("MAIN", effectiveTid);
  const fallbackStoragePath = scopedHqStoragePath(
    SETTINGS_STORAGE_FALLBACK_PATH,
    effectiveTid
  );

  if (!usingFallback) {
    const { error: upsertErr } = await supabaseAdmin
      .from("hq_company_settings")
      .upsert(
        {
          setting_key: mainSettingKey,
          company_name: nextSettings.company_name,
          company_code: nextSettings.company_code,
          ceo_names: nextSettings.ceo_names,
          phone: nextSettings.phone,
          founded_date: nextSettings.founded_date || null,
          address: nextSettings.address,
          business_reg_no: nextSettings.business_reg_no || null,
          corp_reg_no: nextSettings.corp_reg_no || null,
          cover_image_url: nextSettings.cover_image_url,
          logo_image_url: nextSettings.logo_image_url,
          seals_json: nextSettings.seals,
          holidays_json: nextSettings.holidays_by_year,
          holiday_groups_json: nextSettings.holiday_groups,
          affiliates_json: nextSettings.affiliates,
          extra_settings: nextSettings.extra_settings,
          updated_by: actorLabel,
          updated_at: nowIso,
        },
        { onConflict: "setting_key" }
      );
    if (upsertErr && !isMissingHqTableError(upsertErr)) {
      throw new Error(upsertErr.message);
    }
  }

  if (fallbackStoragePath) {
    const jsonBytes = new TextEncoder().encode(
      JSON.stringify(nextSettings, null, 2)
    );
    await supabaseAdmin.storage
      .from(SETTINGS_STORAGE_BUCKET)
      .upload(fallbackStoragePath, jsonBytes, {
        contentType: "application/json",
        upsert: true,
      })
      .catch(() => {});
  }

  return nextSettings;
}

export async function readWorkflowMetaPayload(
  supabaseAdmin: SupabaseClient
): Promise<StoredWorkflowMetaPayload> {
  try {
    const parsed = await readHqKvPayload<Partial<StoredWorkflowMetaPayload>>(
      supabaseAdmin,
      "WORKFLOW_META",
      WORKFLOW_META_STORAGE_PATH
    );
    if (parsed) {
      return {
        docMetaById:
          parsed.docMetaById && typeof parsed.docMetaById === "object"
            ? parsed.docMetaById
            : {},
        starredByUser:
          parsed.starredByUser && typeof parsed.starredByUser === "object"
            ? parsed.starredByUser
            : {},
        savedViewsByUser:
          parsed.savedViewsByUser && typeof parsed.savedViewsByUser === "object"
            ? parsed.savedViewsByUser
            : {},
        notificationsByUser:
          parsed.notificationsByUser &&
          typeof parsed.notificationsByUser === "object"
            ? parsed.notificationsByUser
            : {},
      };
    }
  } catch {
    // ignore missing
  }
  return {
    docMetaById: {},
    starredByUser: {},
    savedViewsByUser: {},
    notificationsByUser: {},
  };
}

export async function writeWorkflowMetaPayload(
  supabaseAdmin: SupabaseClient,
  payload: StoredWorkflowMetaPayload
): Promise<void> {
  await writeHqKvPayload(
    supabaseAdmin,
    "WORKFLOW_META",
    payload,
    WORKFLOW_META_STORAGE_PATH
  );
}

export async function mutateWorkflowMetaPayload<R = StoredWorkflowMetaPayload>(
  supabaseAdmin: SupabaseClient,
  mutator: (meta: StoredWorkflowMetaPayload) => {
    nextMeta?: StoredWorkflowMetaPayload;
    result?: R;
    skipWrite?: boolean;
  } | void
): Promise<R> {
  return mutateHqKvPayload<Partial<StoredWorkflowMetaPayload>, R>(
    supabaseAdmin,
    "WORKFLOW_META",
    (raw) => {
      const working: StoredWorkflowMetaPayload = {
        docMetaById:
          raw?.docMetaById && typeof raw.docMetaById === "object"
            ? { ...raw.docMetaById }
            : {},
        starredByUser:
          raw?.starredByUser && typeof raw.starredByUser === "object"
            ? { ...raw.starredByUser }
            : {},
        savedViewsByUser:
          raw?.savedViewsByUser && typeof raw.savedViewsByUser === "object"
            ? { ...raw.savedViewsByUser }
            : {},
        notificationsByUser:
          raw?.notificationsByUser &&
          typeof raw.notificationsByUser === "object"
            ? { ...raw.notificationsByUser }
            : {},
      };
      const out = mutator(working);
      const nextMeta = out && out.nextMeta ? out.nextMeta : working;
      const result =
        out && out.result !== undefined
          ? out.result
          : (nextMeta as unknown as R);
      return {
        nextPayload: nextMeta,
        result,
        skipWrite: out ? out.skipWrite : false,
      };
    },
    { legacyStoragePath: WORKFLOW_META_STORAGE_PATH }
  );
}

const MAX_NOTIFS_PER_USER = 80;

export async function appendWorkflowNotificationsServer(
  supabaseAdmin: SupabaseClient,
  items: HqWorkflowNotificationItem[]
): Promise<void> {
  const valid = (items || []).filter((it) => Boolean(it?.recipient_id));
  if (valid.length === 0) return;

  await mutateWorkflowMetaPayload(supabaseAdmin, (meta) => {
    for (const item of valid) {
      const uid = String(item.recipient_id);
      const prev = Array.isArray(meta.notificationsByUser[uid])
        ? meta.notificationsByUser[uid]
        : [];
      meta.notificationsByUser[uid] = [item, ...prev].slice(
        0,
        MAX_NOTIFS_PER_USER
      );
    }
  });
}
