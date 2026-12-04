// src/lib/hq/companySettingsServer.ts
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  buildExternalDefaultCompanySettings,
  DEFAULT_EXTERNAL_ENABLED_MODULES,
  DEFAULT_HQ_COMPANY_SETTINGS,
  DEFAULT_PRIMARY_ENABLED_MODULES,
  type ExternalCompanySeedMeta,
  formatEmpNoPreview,
} from "./defaultCompanySettings";
import { isMissingHqTableError } from "./serverAuth";
import {
  canFilterByHqTenantColumn,
  getActiveHqTenantContext,
  isMissingTenantIdColumnError,
  isPrimaryHqTenant,
  loadWorkspaceMemberIds,
  markHqTenantColumnMissing,
  PRIMARY_HQ_TENANT_ID,
  scopedHqSettingKey,
  scopedHqStoragePath,
} from "./tenantScopeServer";
import type { HqCompanySettings } from "./types";

export { formatEmpNoPreview };

export const SETTINGS_STORAGE_BUCKET = "system_images";
export const SETTINGS_STORAGE_FALLBACK_PATH =
  "hq_system_config/company_settings.json";

export interface NormalizeCompanySettingsOptions {
  isExternalHq?: boolean;
  externalSeed?: ExternalCompanySeedMeta;
}

const LEGACY_SEED_OT_OR_LEAVE_ID_RE = /^(?:lvm-)?otm-[a-z]+$/i;
const LEGACY_SEED_WORK_MEMBER_ID_RE = /^wm-[a-z]+$/i;

function sanitizeAssignedPolicyMembers<T extends { id?: string }>(
  list: T[] | undefined | null
): T[] {
  if (!Array.isArray(list)) return [];
  return list.filter(
    (m) => m && !LEGACY_SEED_OT_OR_LEAVE_ID_RE.test(String(m.id || ""))
  );
}

export function normalizeCompanySettings(
  raw: any,
  options?: NormalizeCompanySettingsOptions
): HqCompanySettings {
  const isExternal = Boolean(options?.isExternalHq);
  const def = isExternal
    ? buildExternalDefaultCompanySettings(options?.externalSeed)
    : DEFAULT_HQ_COMPANY_SETTINGS;

  const defaultModules = isExternal
    ? DEFAULT_EXTERNAL_ENABLED_MODULES
    : DEFAULT_PRIMARY_ENABLED_MODULES;

  const seedModules = options?.externalSeed?.enabledModules;
  const platformCeiling = isExternal
    ? {
        publishing: Boolean(seedModules?.publishing),
        editorial: Boolean(seedModules?.editorial),
        analytics: Boolean(seedModules?.analytics),
        contest_db: Boolean(seedModules?.contest_db),
      }
    : {
        publishing: seedModules?.publishing !== false,
        editorial: seedModules?.editorial !== false,
        analytics: seedModules?.analytics !== false,
        contest_db: seedModules?.contest_db !== false,
      };

  if (!raw || typeof raw !== "object") {
    return {
      ...def,
      extra_settings: {
        ...def.extra_settings,
        enabled_modules: {
          publishing: platformCeiling.publishing
            ? (def.extra_settings.enabled_modules?.publishing ?? defaultModules.publishing) !== false
            : false,
          editorial: platformCeiling.editorial
            ? (def.extra_settings.enabled_modules?.editorial ?? defaultModules.editorial) !== false
            : false,
          analytics: platformCeiling.analytics
            ? (def.extra_settings.enabled_modules?.analytics ?? defaultModules.analytics) !== false
            : false,
          contest_db: platformCeiling.contest_db
            ? (def.extra_settings.enabled_modules?.contest_db ?? defaultModules.contest_db) !== false
            : false,
        },
        platform_enabled_modules: platformCeiling,
      },
    };
  }

  const rawHolidays = raw.holidays_json || raw.holidays_by_year || {};
  const mergedHolidays: HqCompanySettings["holidays_by_year"] = {
    "2025": Array.isArray(rawHolidays["2025"])
      ? rawHolidays["2025"]
      : def.holidays_by_year["2025"],
    "2026": Array.isArray(rawHolidays["2026"])
      ? rawHolidays["2026"]
      : def.holidays_by_year["2026"],
    "2027": Array.isArray(rawHolidays["2027"])
      ? rawHolidays["2027"]
      : def.holidays_by_year["2027"],
    ...Object.fromEntries(
      Object.entries(rawHolidays).filter(
        ([k, v]) => !["2025", "2026", "2027"].includes(k) && Array.isArray(v)
      )
    ),
  };

  const incomingExtra =
    raw.extra_settings && typeof raw.extra_settings === "object"
      ? raw.extra_settings
      : {};

  const rawModules =
    incomingExtra.enabled_modules &&
    typeof incomingExtra.enabled_modules === "object"
      ? incomingExtra.enabled_modules
      : def.extra_settings.enabled_modules || defaultModules;

  return {
    company_name: String(raw.company_name || def.company_name),
    company_code: String(raw.company_code || def.company_code),
    ceo_names:
      Array.isArray(raw.ceo_names) && raw.ceo_names.length > 0
        ? raw.ceo_names.map(String)
        : def.ceo_names,
    phone: String(raw.phone ?? def.phone),
    founded_date: String(raw.founded_date || def.founded_date).slice(0, 10),
    address: String(raw.address ?? def.address),
    business_reg_no: String(raw.business_reg_no ?? def.business_reg_no ?? ""),
    corp_reg_no: String(raw.corp_reg_no || ""),
    cover_image_url: raw.cover_image_url ?? def.cover_image_url ?? null,
    logo_image_url: raw.logo_image_url ?? def.logo_image_url ?? null,
    seals: Array.isArray(raw.seals_json)
      ? raw.seals_json
      : Array.isArray(raw.seals)
        ? raw.seals
        : [],
    holidays_by_year: mergedHolidays,
    holiday_groups: Array.isArray(raw.holiday_groups_json)
      ? raw.holiday_groups_json
      : Array.isArray(raw.holiday_groups)
        ? raw.holiday_groups
        : [],
    affiliates: Array.isArray(raw.affiliates_json)
      ? raw.affiliates_json
      : Array.isArray(raw.affiliates)
        ? raw.affiliates
        : [],
    extra_settings: {
      ...def.extra_settings,
      ...incomingExtra,
      workspace_subtitle:
        typeof incomingExtra.workspace_subtitle === "string" &&
        incomingExtra.workspace_subtitle.trim()
          ? incomingExtra.workspace_subtitle.trim()
          : def.extra_settings.workspace_subtitle,
      enabled_modules: {
        publishing: platformCeiling.publishing
          ? rawModules.publishing !== false
          : false,
        editorial: platformCeiling.editorial
          ? rawModules.editorial !== false
          : false,
        analytics: platformCeiling.analytics
          ? rawModules.analytics !== false
          : false,
        contest_db: platformCeiling.contest_db
          ? rawModules.contest_db !== false
          : false,
      },
      platform_enabled_modules: platformCeiling,
      doc_folders: Array.isArray(incomingExtra.doc_folders)
        ? incomingExtra.doc_folders
        : def.extra_settings.doc_folders,
      approval_policies: (() => {
        const baseList = def.extra_settings.approval_policies || [];
        const stripExternalPreset = (pol: any) => {
          if (!isExternal || !pol || typeof pol !== "object") return pol;
          const cleanSteps = Array.isArray(pol.steps)
            ? pol.steps
                .map((st: any) => ({
                  ...st,
                  assignees: Array.isArray(st?.assignees)
                    ? st.assignees.filter(
                        (a: any) =>
                          a &&
                          !String(a.id || "")
                            .toLowerCase()
                            .startsWith("preset-")
                      )
                    : [],
                }))
                .filter((st: any) => st.assignees.length > 0)
                .map((st: any, idx: number) => ({ ...st, step_order: idx + 1 }))
            : [];
          const cleanCc = Array.isArray(pol.cc_list)
            ? pol.cc_list.filter(
                (c: any) =>
                  c &&
                  !String(c.id || "")
                    .toLowerCase()
                    .startsWith("preset-")
              )
            : [];
          const cleanReqRules = Array.isArray(pol.requester_rules)
            ? pol.requester_rules.filter(
                (r: any) =>
                  r && !String(r.id || "").startsWith("rr-")
              )
            : [];
          return {
            ...pol,
            cc_list: cleanCc,
            steps: cleanSteps,
            requester_rules: cleanReqRules,
          };
        };

        if (
          !Array.isArray(incomingExtra.approval_policies) ||
          incomingExtra.approval_policies.length === 0
        ) {
          return baseList.map(stripExternalPreset);
        }
        const legacyRemoved = new Set(["mi-bank", "rd-withholding"]);
        const savedFiltered = incomingExtra.approval_policies.filter(
          (p: any) => p && !legacyRemoved.has(String(p.id))
        );
        const savedById = new Map(
          savedFiltered.map((p: any) => [String(p.id), p])
        );
        const merged = baseList.map((defPol) =>
          stripExternalPreset(
            savedById.has(defPol.id) ? savedById.get(defPol.id) : defPol
          )
        );
        const defaultIds = new Set(baseList.map((p) => p.id));
        const customAdded = savedFiltered
          .filter((p: any) => !defaultIds.has(String(p.id)))
          .map(stripExternalPreset);
        return [...merged, ...customAdded];
      })(),
      approval_templates: Array.isArray(incomingExtra.approval_templates)
        ? incomingExtra.approval_templates
        : def.extra_settings.approval_templates,
      work_rules: (() => {
        const baseRules =
          Array.isArray(incomingExtra.work_rules) &&
          incomingExtra.work_rules.length > 0
            ? incomingExtra.work_rules
            : def.extra_settings.work_rules || [];
        if (!isExternal) return baseRules;
        return baseRules.map((r: any) => ({
          ...r,
          assigned_members: Array.isArray(r?.assigned_members)
            ? r.assigned_members.filter(
                (m: any) =>
                  m && !LEGACY_SEED_WORK_MEMBER_ID_RE.test(String(m.id || ""))
              )
            : [],
        }));
      })(),
      work_condition_rules:
        Array.isArray(incomingExtra.work_condition_rules) &&
        incomingExtra.work_condition_rules.length > 0
          ? incomingExtra.work_condition_rules
          : def.extra_settings.work_condition_rules,
      work_form_policies:
        Array.isArray(incomingExtra.work_form_policies) &&
        incomingExtra.work_form_policies.length > 0
          ? incomingExtra.work_form_policies
          : def.extra_settings.work_form_policies,
      overtime_comp_settings: (() => {
        const baseOt = incomingExtra.overtime_comp_settings
          ? {
              ...def.extra_settings.overtime_comp_settings,
              ...incomingExtra.overtime_comp_settings,
              policies:
                Array.isArray(incomingExtra.overtime_comp_settings.policies) &&
                incomingExtra.overtime_comp_settings.policies.length > 0
                  ? incomingExtra.overtime_comp_settings.policies
                  : def.extra_settings.overtime_comp_settings?.policies || [],
            }
          : def.extra_settings.overtime_comp_settings;
        if (!baseOt) return baseOt;
        return {
          ...baseOt,
          policies: (baseOt.policies || []).map((pol: any) => ({
            ...pol,
            assigned_members: sanitizeAssignedPolicyMembers(
              pol?.assigned_members
            ),
          })),
        };
      })(),
      workplaces:
        Array.isArray(incomingExtra.workplaces) &&
        incomingExtra.workplaces.length > 0
          ? incomingExtra.workplaces
          : def.extra_settings.workplaces,
      workplace_ips: Array.isArray(incomingExtra.workplace_ips)
        ? incomingExtra.workplace_ips
        : def.extra_settings.workplace_ips,
      annual_leave_settings: (() => {
        const baseAl = incomingExtra.annual_leave_settings
          ? {
              ...def.extra_settings.annual_leave_settings,
              ...incomingExtra.annual_leave_settings,
              policies:
                Array.isArray(incomingExtra.annual_leave_settings.policies) &&
                incomingExtra.annual_leave_settings.policies.length > 0
                  ? incomingExtra.annual_leave_settings.policies
                  : def.extra_settings.annual_leave_settings?.policies || [],
            }
          : def.extra_settings.annual_leave_settings;
        if (!baseAl) return baseAl;
        return {
          ...baseAl,
          policies: (baseAl.policies || []).map((pol: any) => ({
            ...pol,
            assigned_members: sanitizeAssignedPolicyMembers(
              pol?.assigned_members
            ),
          })),
        };
      })(),
      custom_leaves:
        Array.isArray(incomingExtra.custom_leaves) &&
        incomingExtra.custom_leaves.length > 0
          ? (() => {
              const defList = def.extra_settings.custom_leaves || [];
              const defById = new Map(defList.map((d) => [d.id, d]));

              const upgraded = incomingExtra.custom_leaves.map((cl: any) => {
                if (!cl || typeof cl !== "object") return cl;
                const matchedDef = defById.get(String(cl.id || ""));
                if (matchedDef && !cl._flex_v2) {
                  return { ...matchedDef, _subfertility_4d_law_2026: true };
                }
                if (
                  String(cl.id || "") === "cl-subfertility" &&
                  !cl._subfertility_4d_law_2026
                ) {
                  const prevPaid = Number(cl.partial_paid_days || 0);
                  const prevAmt = Number(cl.grant_amount || 0);
                  const prevDesc = String(cl.description || "");
                  return {
                    calendar_share_mode: "LEAVE_LABEL",
                    ...cl,
                    description: prevDesc.includes("매년 최대 3일까지")
                      ? "난임 치료를 위해 사용하는 휴가입니다."
                      : prevDesc || "난임 치료를 위해 사용하는 휴가입니다.",
                    grant_amount: prevAmt < 6 ? 6 : prevAmt,
                    pay_type:
                      cl.pay_type === "유급" ? "유급" : "일부 유급",
                    partial_paid_days:
                      cl.pay_type === "유급"
                        ? prevPaid
                        : Math.max(4, prevPaid),
                    _subfertility_4d_law_2026: true,
                  };
                }
                return {
                  calendar_share_mode: "LEAVE_LABEL",
                  ...cl,
                };
              });

              const existingIds = new Set(
                upgraded.map((c: any) => String(c?.id || ""))
              );
              const missingDefaults = defList.filter(
                (d) => d.is_mandatory && !existingIds.has(d.id)
              );
              return [...upgraded, ...missingDefaults];
            })()
          : def.extra_settings.custom_leaves,
      payroll_settings: incomingExtra.payroll_settings
        ? {
            ...def.extra_settings.payroll_settings,
            ...incomingExtra.payroll_settings,
            pay_items:
              Array.isArray(incomingExtra.payroll_settings.pay_items) &&
              incomingExtra.payroll_settings.pay_items.length > 0
                ? incomingExtra.payroll_settings.pay_items
                : def.extra_settings.payroll_settings?.pay_items || [],
            deduction_items:
              Array.isArray(incomingExtra.payroll_settings.deduction_items) &&
              incomingExtra.payroll_settings.deduction_items.length > 0
                ? incomingExtra.payroll_settings.deduction_items
                : def.extra_settings.payroll_settings?.deduction_items || [],
          }
        : def.extra_settings.payroll_settings,
      retiree_doc_settings:
        Array.isArray(incomingExtra.retiree_doc_settings) &&
        incomingExtra.retiree_doc_settings.length > 0
          ? incomingExtra.retiree_doc_settings
          : def.extra_settings.retiree_doc_settings,
      security_settings: incomingExtra.security_settings
        ? {
            ...def.extra_settings.security_settings,
            ...incomingExtra.security_settings,
            allowed_ips: Array.isArray(
              incomingExtra.security_settings.allowed_ips
            )
              ? incomingExtra.security_settings.allowed_ips
              : [],
            temp_auth_codes: Array.isArray(
              incomingExtra.security_settings.temp_auth_codes
            )
              ? incomingExtra.security_settings.temp_auth_codes
              : [],
          }
        : def.extra_settings.security_settings,
      permission_settings: incomingExtra.permission_settings
        ? {
            ...def.extra_settings.permission_settings,
            ...incomingExtra.permission_settings,
            super_admin_names:
              Array.isArray(
                incomingExtra.permission_settings.super_admin_names
              ) &&
              incomingExtra.permission_settings.super_admin_names.length > 0
                ? incomingExtra.permission_settings.super_admin_names
                : def.extra_settings.permission_settings?.super_admin_names ||
                  [],
            groups: Array.isArray(incomingExtra.permission_settings.groups)
              ? incomingExtra.permission_settings.groups
              : def.extra_settings.permission_settings?.groups || [],
          }
        : def.extra_settings.permission_settings,
      integration_settings: incomingExtra.integration_settings
        ? {
            slack: {
              ...def.extra_settings.integration_settings!.slack,
              ...(incomingExtra.integration_settings.slack || {}),
            },
            google_calendar: {
              ...def.extra_settings.integration_settings!.google_calendar,
              ...(incomingExtra.integration_settings.google_calendar || {}),
            },
            secom: {
              ...def.extra_settings.integration_settings!.secom,
              ...(incomingExtra.integration_settings.secom || {}),
              member_mappings: Array.isArray(
                incomingExtra.integration_settings.secom?.member_mappings
              )
                ? incomingExtra.integration_settings.secom.member_mappings
                : [],
            },
            adt_caps: {
              ...def.extra_settings.integration_settings!.adt_caps,
              ...(incomingExtra.integration_settings.adt_caps || {}),
              member_mappings: Array.isArray(
                incomingExtra.integration_settings.adt_caps?.member_mappings
              )
                ? incomingExtra.integration_settings.adt_caps.member_mappings
                : [],
            },
            kt_telecop: {
              ...def.extra_settings.integration_settings!.kt_telecop,
              ...(incomingExtra.integration_settings.kt_telecop || {}),
              member_mappings: Array.isArray(
                incomingExtra.integration_settings.kt_telecop?.member_mappings
              )
                ? incomingExtra.integration_settings.kt_telecop.member_mappings
                : [],
            },
          }
        : def.extra_settings.integration_settings,
      info_approval_policy: {
        ...def.extra_settings.info_approval_policy,
        ...(incomingExtra.info_approval_policy || {}),
      },
    },
    updated_by: raw.updated_by || null,
    updated_at: raw.updated_at || null,
  };
}

async function fetchExternalSeedFromTenantTable(
  supabaseAdmin: SupabaseClient,
  tenantId: string
): Promise<ExternalCompanySeedMeta | undefined> {
  try {
    const { data } = await supabaseAdmin
      .from("academy_tenant")
      .select("*")
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (!data) return undefined;
    return {
      companyName: data.name || undefined,
      companyCode: data.company_code || undefined,
      ceoName: data.ceo_name || undefined,
      phone: data.phone || undefined,
      address: data.address || undefined,
      businessRegNo: data.business_number || undefined,
      logoImageUrl: data.logo_url || null,
      workspaceSubtitle: data.workspace_subtitle || undefined,
      enabledModules:
        data.enabled_modules && typeof data.enabled_modules === "object"
          ? data.enabled_modules
          : undefined,
    };
  } catch {
    return undefined;
  }
}

export async function readCompanySettingsServer(
  supabaseAdmin: SupabaseClient,
  options?: {
    tenantId?: string | null;
    isExternalHq?: boolean;
    externalSeed?: ExternalCompanySeedMeta;
  }
): Promise<{ settings: HqCompanySettings; usingFallback: boolean }> {
  const activeCtx = getActiveHqTenantContext();
  const effectiveTenantId =
    options?.tenantId !== undefined
      ? options.tenantId || PRIMARY_HQ_TENANT_ID
      : activeCtx?.workspaceTenantId || PRIMARY_HQ_TENANT_ID;

  const isExternal =
    options?.isExternalHq !== undefined
      ? options.isExternalHq
      : !isPrimaryHqTenant(effectiveTenantId);

  const settingKey = scopedHqSettingKey("MAIN", effectiveTenantId);
  const fallbackStoragePath = scopedHqStoragePath(
    SETTINGS_STORAGE_FALLBACK_PATH,
    effectiveTenantId
  );

  const { data, error } = await supabaseAdmin
    .from("hq_company_settings")
    .select("*")
    .eq("setting_key", settingKey)
    .maybeSingle();

  let externalSeed = options?.externalSeed;
  if (!externalSeed) {
    externalSeed = await fetchExternalSeedFromTenantTable(
      supabaseAdmin,
      effectiveTenantId
    );
  }

  const normOpts: NormalizeCompanySettingsOptions = {
    isExternalHq: isExternal,
    externalSeed,
  };

  if (!error) {
    if (data) {
      return {
        settings: normalizeCompanySettings(data, normOpts),
        usingFallback: false,
      };
    }
    return {
      settings: normalizeCompanySettings(null, normOpts),
      usingFallback: false,
    };
  }

  if (isMissingHqTableError(error) && fallbackStoragePath) {
    try {
      const { data: blob } = await supabaseAdmin.storage
        .from(SETTINGS_STORAGE_BUCKET)
        .download(fallbackStoragePath);
      if (blob) {
        const text = await blob.text();
        return {
          settings: normalizeCompanySettings(JSON.parse(text), normOpts),
          usingFallback: true,
        };
      }
    } catch {
      // ignore missing fallback file
    }
    return {
      settings: normalizeCompanySettings(null, normOpts),
      usingFallback: true,
    };
  }

  return {
    settings: normalizeCompanySettings(null, normOpts),
    usingFallback: true,
  };
}

export async function generateEmployeeNoByPolicy(
  supabaseAdmin: SupabaseClient,
  settings: HqCompanySettings,
  employmentType: string,
  hireDateIso: string,
  fallbackUid: string,
  tenantId?: string | null
): Promise<string> {
  const effectiveTenantId =
    tenantId !== undefined
      ? tenantId || PRIMARY_HQ_TENANT_ID
      : getActiveHqTenantContext()?.workspaceTenantId || PRIMARY_HQ_TENANT_ID;

  const policies = settings.extra_settings?.emp_no_policies || [];
  const matched = policies.find(
    (p) =>
      p.target_employment === "전체" || p.target_employment === employmentType
  );

  if (!matched) {
    const year =
      String(hireDateIso).slice(0, 4) || String(new Date().getFullYear());
    const prefix = isPrimaryHqTenant(effectiveTenantId) ? "HQ" : "EMP";
    return `${prefix}-${year}-${fallbackUid.slice(0, 4).toUpperCase()}`;
  }

  const dt = hireDateIso.replace(/[^0-9]/g, "");
  const yyyy = dt.slice(0, 4) || String(new Date().getFullYear());
  const mm = dt.slice(4, 6) || "01";
  let dateStr = "";
  if (matched.date_part === "YYYYMM") dateStr = `${yyyy}${mm}`;
  else if (matched.date_part === "YYYY") dateStr = yyyy;
  else if (matched.date_part === "YY") dateStr = yyyy.slice(2, 4);

  const basePrefix = `${matched.prefix || ""}${dateStr}`;
  const digits = Math.min(6, Math.max(2, Number(matched.seq_digits || 2)));

  let empRows: Array<{ employee_no?: string | null }> = [];
  if (canFilterByHqTenantColumn()) {
    const { data, error } = await supabaseAdmin
      .from("hq_member_profile")
      .select("employee_no")
      .eq("tenant_id", effectiveTenantId);
    if (error && isMissingTenantIdColumnError(error)) {
      markHqTenantColumnMissing();
    } else if (data) {
      empRows = data;
    }
  }

  if (empRows.length === 0 && !canFilterByHqTenantColumn()) {
    const [memberIds, allRes] = await Promise.all([
      loadWorkspaceMemberIds(supabaseAdmin, effectiveTenantId),
      supabaseAdmin
        .from("hq_member_profile")
        .select("instructor_id, employee_no"),
    ]);
    empRows = (allRes.data || []).filter((r: any) =>
      memberIds.has(String(r.instructor_id))
    );
  }

  let maxSeq = Math.max(0, Number(matched.start_seq || 1) - 1);
  empRows.forEach((r: any) => {
    const emp = String(r.employee_no || "");
    if (emp.startsWith(basePrefix)) {
      const tail = emp.slice(basePrefix.length);
      if (/^\d+$/.test(tail)) {
        maxSeq = Math.max(maxSeq, Number(tail));
      }
    }
  });

  const nextSeq = maxSeq + 1;
  return `${basePrefix}${String(nextSeq).padStart(digits, "0")}`;
}
