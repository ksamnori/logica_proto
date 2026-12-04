// src/app/api/hq/settings/route.ts
import { NextRequest, NextResponse } from "next/server";
import { appendHqAuditLog } from "@/lib/hq/auditLogServer";
import {
  readCompanySettingsServer,
  SETTINGS_STORAGE_BUCKET,
  SETTINGS_STORAGE_FALLBACK_PATH,
} from "@/lib/hq/companySettingsServer";
import {
  apiFail,
  getSupabaseAdmin,
  invalidateHqCallerCache,
  isMissingHqColumnError,
  isMissingHqTableError,
  requireHqCaller,
} from "@/lib/hq/serverAuth";
import {
  canFilterByHqTenantColumn,
  isMissingTenantIdColumnError,
  loadWorkspaceMemberIds,
  markHqTenantColumnMissing,
  scopedHqSettingKey,
  scopedHqStoragePath,
} from "@/lib/hq/tenantScopeServer";
import type { HqCompanySettings } from "@/lib/hq/types";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    const supabaseAdmin = getSupabaseAdmin();
    const [{ settings, usingFallback }, tenantRes] = await Promise.all([
      readCompanySettingsServer(supabaseAdmin, {
        tenantId: caller.workspaceTenantId,
        isExternalHq: caller.isExternalHq,
      }),
      supabaseAdmin
        .from("academy_tenant")
        .select("tenant_id, name, tenant_type, company_group_id")
        .order("name", { ascending: true }),
    ]);

    // 동일 법인 그룹에 속한 직영 지점만 계열사·사업장 후보로 반환 (외부 분양 회사 격리)
    const tenantBranches = (tenantRes.data || [])
      .filter((t: any) => {
        const tid = String(t.tenant_id);
        return (
          caller.groupTenantIds.has(tid) && !caller.hqTenantIds.has(tid)
        );
      })
      .map((t: any) => ({
        tenant_id: String(t.tenant_id),
        name: String(t.name || ""),
        tenant_type: String(t.tenant_type || ""),
      }));

    return NextResponse.json({
      success: true,
      usingFallback,
      data: {
        canEdit: caller.isHrManager || caller.isHqAdmin,
        workspaceTenantId: caller.workspaceTenantId,
        workspaceTenantType: caller.workspaceTenantType,
        isExternalHq: caller.isExternalHq,
        isWorkspaceSwitched: caller.isWorkspaceSwitched,
        companyGroupId: caller.companyGroupId,
        settings,
        tenantBranches,
      },
    });
  } catch (e: any) {
    console.error("HQ settings GET error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    if (!caller.isHrManager && !caller.isHqAdmin) {
      return apiFail(
        "회사 기본 설정 변경은 인사관리자 또는 최고관리자만 가능합니다.",
        403
      );
    }

    const body = await req.json();
    const supabaseAdmin = getSupabaseAdmin();
    const { settings: current, usingFallback } =
      await readCompanySettingsServer(supabaseAdmin, {
        tenantId: caller.workspaceTenantId,
        isExternalHq: caller.isExternalHq,
      });

    const nowIso = new Date().toISOString();
    const actorLabel = `${caller.name} (${caller.jobTitle})`;

    const next: HqCompanySettings = {
      company_name:
        body.company_name !== undefined
          ? String(body.company_name).trim() || current.company_name
          : current.company_name,
      company_code:
        body.company_code !== undefined
          ? String(body.company_code).trim() || current.company_code
          : current.company_code,
      ceo_names:
        Array.isArray(body.ceo_names) && body.ceo_names.length > 0
          ? body.ceo_names.map((s: any) => String(s).trim()).filter(Boolean)
          : current.ceo_names,
      phone:
        body.phone !== undefined ? String(body.phone).trim() : current.phone,
      founded_date:
        body.founded_date !== undefined
          ? String(body.founded_date || current.founded_date)
          : current.founded_date,
      address:
        body.address !== undefined
          ? String(body.address).trim()
          : current.address,
      business_reg_no:
        body.business_reg_no !== undefined
          ? String(body.business_reg_no).trim()
          : current.business_reg_no,
      corp_reg_no:
        body.corp_reg_no !== undefined
          ? String(body.corp_reg_no).trim()
          : current.corp_reg_no,
      cover_image_url:
        body.cover_image_url !== undefined
          ? body.cover_image_url || null
          : current.cover_image_url,
      logo_image_url:
        body.logo_image_url !== undefined
          ? body.logo_image_url || null
          : current.logo_image_url,
      seals: Array.isArray(body.seals) ? body.seals : current.seals,
      holidays_by_year:
        body.holidays_by_year && typeof body.holidays_by_year === "object"
          ? { ...current.holidays_by_year, ...body.holidays_by_year }
          : current.holidays_by_year,
      holiday_groups: Array.isArray(body.holiday_groups)
        ? body.holiday_groups
        : current.holiday_groups,
      affiliates: Array.isArray(body.affiliates)
        ? body.affiliates
        : current.affiliates,
      extra_settings:
        body.extra_settings && typeof body.extra_settings === "object"
          ? (() => {
              const platformCeiling =
                current.extra_settings.platform_enabled_modules ||
                (caller.isExternalHq
                  ? {
                      publishing: false,
                      editorial: false,
                      analytics: false,
                      contest_db: false,
                    }
                  : {
                      publishing: true,
                      editorial: true,
                      analytics: true,
                      contest_db: true,
                    });
              const reqMods =
                body.extra_settings.enabled_modules &&
                typeof body.extra_settings.enabled_modules === "object"
                  ? body.extra_settings.enabled_modules
                  : null;
              const curMods = current.extra_settings.enabled_modules || {};
              const nextEnabledModules = reqMods
                ? {
                    publishing: platformCeiling.publishing
                      ? Boolean(reqMods.publishing ?? curMods.publishing)
                      : false,
                    editorial: platformCeiling.editorial
                      ? Boolean(reqMods.editorial ?? curMods.editorial)
                      : false,
                    analytics: platformCeiling.analytics
                      ? Boolean(reqMods.analytics ?? curMods.analytics)
                      : false,
                    contest_db: platformCeiling.contest_db
                      ? Boolean(reqMods.contest_db ?? curMods.contest_db)
                      : false,
                  }
                : current.extra_settings.enabled_modules;

              return {
                ...current.extra_settings,
                ...body.extra_settings,
                info_approval_policy: {
                  ...current.extra_settings.info_approval_policy,
                  ...(body.extra_settings.info_approval_policy || {}),
                },
                enabled_modules: nextEnabledModules,
                platform_enabled_modules: platformCeiling,
              };
            })()
          : current.extra_settings,
      updated_by: actorLabel,
      updated_at: nowIso,
    };

    const mainSettingKey = scopedHqSettingKey("MAIN", caller.workspaceTenantId);
    const fallbackStoragePath = scopedHqStoragePath(
      SETTINGS_STORAGE_FALLBACK_PATH,
      caller.workspaceTenantId
    );

    if (!usingFallback) {
      const { error: upsertErr } = await supabaseAdmin
        .from("hq_company_settings")
        .upsert(
          {
            setting_key: mainSettingKey,
            company_name: next.company_name,
            company_code: next.company_code,
            ceo_names: next.ceo_names,
            phone: next.phone,
            founded_date: next.founded_date || null,
            address: next.address,
            business_reg_no: next.business_reg_no || null,
            corp_reg_no: next.corp_reg_no || null,
            cover_image_url: next.cover_image_url,
            logo_image_url: next.logo_image_url,
            seals_json: next.seals,
            holidays_json: next.holidays_by_year,
            holiday_groups_json: next.holiday_groups,
            affiliates_json: next.affiliates,
            extra_settings: next.extra_settings,
            updated_by: actorLabel,
            updated_at: nowIso,
          },
          { onConflict: "setting_key" }
        );

      if (upsertErr && !isMissingHqTableError(upsertErr)) {
        return apiFail(`설정 저장 실패: ${upsertErr.message}`, 500);
      }
    }

    // academy_tenant 테이블의 기업명·로고·대표자·연락처·활성모듈도 동기화
    const baseTenantPatch: Record<string, any> = {
      name: next.company_name,
      ceo_name: next.ceo_names[0] || null,
      phone: next.phone || null,
      address: next.address || null,
      business_number: next.business_reg_no || null,
      logo_url: next.logo_image_url || null,
    };
    const extTenantPatch: Record<string, any> = {
      ...baseTenantPatch,
      company_code: next.company_code || null,
      workspace_subtitle: next.extra_settings?.workspace_subtitle || null,
      enabled_modules: next.extra_settings?.enabled_modules || {},
    };
    const tenantSync = await supabaseAdmin
      .from("academy_tenant")
      .update(extTenantPatch)
      .eq("tenant_id", caller.workspaceTenantId);
    if (tenantSync.error) {
      if (isMissingHqColumnError(tenantSync.error)) {
        await supabaseAdmin
          .from("academy_tenant")
          .update(baseTenantPatch)
          .eq("tenant_id", caller.workspaceTenantId)
          .then(
            () => {},
            () => {}
          );
      } else if (
        String((tenantSync.error as any)?.code || "") === "23505" ||
        String(tenantSync.error.message || "").includes(
          "idx_academy_tenant_company_code_uniq"
        )
      ) {
        return apiFail(
          `이미 다른 기업 워크스페이스에서 사용 중인 회사 고유 코드(${next.company_code})입니다. 다른 회사코드를 입력해 주세요.`,
          400
        );
      }
    }

    if (fallbackStoragePath) {
      const jsonBytes = new TextEncoder().encode(JSON.stringify(next, null, 2));
      await supabaseAdmin.storage
        .from(SETTINGS_STORAGE_BUCKET)
        .upload(fallbackStoragePath, jsonBytes, {
          contentType: "application/json",
          upsert: true,
        })
        .catch(() => {});
    }

    // 조직도 설정에서 조직 이름이 변경된 경우 현재 워크스페이스 소속 구성원만 부서명 동기화
    if (body?.org_rename_map && typeof body.org_rename_map === "object") {
      const entries = Object.entries(
        body.org_rename_map as Record<string, string>
      ).filter(
        ([oldName, newName]) => oldName && newName && oldName !== newName
      );

      for (const [oldName, newName] of entries) {
        await supabaseAdmin
          .from("instructor")
          .update({ department: newName })
          .eq("tenant_id", caller.workspaceTenantId)
          .eq("department", oldName);

        if (canFilterByHqTenantColumn()) {
          const profUpd = await supabaseAdmin
            .from("hq_member_profile")
            .update({ department: newName, updated_at: nowIso })
            .eq("tenant_id", caller.workspaceTenantId)
            .eq("department", oldName);
          if (profUpd.error && isMissingTenantIdColumnError(profUpd.error)) {
            markHqTenantColumnMissing();
          }
        }
        if (!canFilterByHqTenantColumn()) {
          const memberIds = await loadWorkspaceMemberIds(
            supabaseAdmin,
            caller.workspaceTenantId
          );
          if (memberIds.size > 0) {
            await supabaseAdmin
              .from("hq_member_profile")
              .update({ department: newName, updated_at: nowIso })
              .in("instructor_id", Array.from(memberIds))
              .eq("department", oldName);
          }
        }
      }
    }

    invalidateHqCallerCache();

    await appendHqAuditLog(supabaseAdmin, req, {
      activity_type: "권한 변경",
      user_id: caller.userId,
      user_name: caller.name,
      user_email: caller.email,
      department: caller.department,
      event_type: "수정",
      info_type: "회사설정",
      description:
        String(body?.audit_description || "").trim() ||
        `회사 환경 설정(${next.company_name}) 변경 저장`,
      delegated: caller.isDelegatedHrAdmin,
    }).catch(() => {});

    return NextResponse.json({
      success: true,
      data: { settings: next },
    });
  } catch (e: any) {
    console.error("HQ settings PATCH error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}
