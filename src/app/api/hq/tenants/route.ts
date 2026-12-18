// src/app/api/hq/tenants/route.ts
import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import {
  appendHqAuditLog,
  patchLoginAttemptRecordAtomic,
} from "@/lib/hq/auditLogServer";
import {
  generateEmployeeNoByPolicy,
  readCompanySettingsServer,
  SETTINGS_STORAGE_BUCKET,
  SETTINGS_STORAGE_FALLBACK_PATH,
} from "@/lib/hq/companySettingsServer";
import {
  buildExternalDefaultCompanySettings,
  DEFAULT_EXTERNAL_ENABLED_MODULES,
  DEFAULT_PRIMARY_ENABLED_MODULES,
} from "@/lib/hq/defaultCompanySettings";
import { isPhoneAlreadyRegistered } from "@/lib/hq/hqSignupVerification";
import {
  apiFail,
  getSupabaseAdmin,
  invalidateHqCallerCache,
  isMissingHqColumnError,
  isMissingHqTableError,
  requireHqCaller,
} from "@/lib/hq/serverAuth";
import {
  HQ_WORKSPACE_OVERRIDE_COOKIE,
  normalizeTenantRow,
  PRIMARY_COMPANY_GROUP_ID,
  PRIMARY_HQ_TENANT_ID,
  type RawTenantRow,
  scopedHqSettingKey,
  scopedHqStoragePath,
} from "@/lib/hq/tenantScopeServer";
import type { HqEnabledModules } from "@/lib/hq/types";
import { buildHqVirtualEmail } from "@/lib/virtualEmail";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PROTECTED_PRIMARY_TENANT_IDS = new Set([
  PRIMARY_HQ_TENANT_ID.toLowerCase(),
  "1ff4299c-d72b-4d99-97b0-45fee08e3b73",
]);

function generateCompanyCode(name: string): string {
  const ascii = name
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase()
    .slice(0, 5);
  const prefix = ascii.length >= 2 ? ascii : "CORP";
  const rand = String(Math.floor(1000 + Math.random() * 9000));
  return `${prefix}-${new Date().getFullYear()}-${rand}`;
}

function isUniqueConstraintError(err: any, indexHint?: string): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || "");
  if (indexHint && msg.includes(indexHint)) return true;
  return code === "23505" && (!indexHint || msg.includes(indexHint));
}

export async function GET(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;
    if (!caller.isDevSuperAdmin) {
      return apiFail(
        "플랫폼 수퍼어드민(Lv.6)만 기업·지점 분양 관리를 열람할 수 있습니다.",
        403
      );
    }

    const supabaseAdmin = getSupabaseAdmin();
    const [tenantRes, instRes, settingsRes] = await Promise.all([
      supabaseAdmin
        .from("academy_tenant")
        .select("*")
        .order("created_at", { ascending: true }),
      supabaseAdmin
        .from("instructor")
        .select("instructor_id, tenant_id, status"),
      supabaseAdmin
        .from("hq_company_settings")
        .select(
          "setting_key, company_name, company_code, ceo_names, logo_image_url, extra_settings"
        ),
    ]);

    if (tenantRes.error) {
      return apiFail(tenantRes.error.message, 500);
    }

    const memberCountByTenant = new Map<string, number>();
    (instRes.data || []).forEach((r: any) => {
      const tid = r.tenant_id ? String(r.tenant_id) : "";
      const st = String(r.status || "");
      if (!tid || st === "퇴직" || st === "퇴사") return;
      memberCountByTenant.set(tid, (memberCountByTenant.get(tid) || 0) + 1);
    });

    const settingsByKey = new Map<string, any>();
    (settingsRes.data || []).forEach((s: any) => {
      if (s?.setting_key) settingsByKey.set(String(s.setting_key), s);
    });

    const items = ((tenantRes.data || []) as RawTenantRow[]).map((raw) => {
      const norm = normalizeTenantRow(raw);
      const settingKey = norm.isAnyHqWorkspace
        ? scopedHqSettingKey("MAIN", norm.tenantId)
        : null;
      const savedSetting = settingKey ? settingsByKey.get(settingKey) : null;
      const savedExtra =
        savedSetting?.extra_settings &&
        typeof savedSetting.extra_settings === "object"
          ? savedSetting.extra_settings
          : {};

      const enabledModules: Required<HqEnabledModules> = norm.isPrimaryHq
        ? {
            ...DEFAULT_PRIMARY_ENABLED_MODULES,
            ...(norm.enabledModules || {}),
            ...(savedExtra.enabled_modules || {}),
          }
        : {
            ...DEFAULT_EXTERNAL_ENABLED_MODULES,
            ...(norm.enabledModules || {}),
            ...(savedExtra.enabled_modules || {}),
          };

      return {
        tenant_id: norm.tenantId,
        name: savedSetting?.company_name || norm.name,
        tenant_type: norm.tenantType,
        company_group_id: norm.companyGroupId,
        is_primary_group:
          norm.companyGroupId.toLowerCase() ===
          PRIMARY_COMPANY_GROUP_ID.toLowerCase(),
        company_code:
          savedSetting?.company_code || norm.companyCode || "",
        custom_domain: norm.customDomain || "",
        workspace_subtitle:
          savedExtra.workspace_subtitle ||
          norm.workspaceSubtitle ||
          (norm.isPrimaryHq
            ? "출판 · 연구 본부 올인원 HR"
            : norm.isExternalHq
              ? "올인원 그룹웨어 · HR 워크스페이스"
              : ""),
        logo_url:
          savedSetting?.logo_image_url || raw.logo_url || null,
        ceo_name:
          (Array.isArray(savedSetting?.ceo_names) &&
            savedSetting.ceo_names[0]) ||
          raw.ceo_name ||
          "",
        phone: raw.phone || "",
        address: raw.address || "",
        business_number: raw.business_number || "",
        status: raw.status || "ACTIVE",
        enabled_modules: enabledModules,
        member_count: memberCountByTenant.get(norm.tenantId) || 0,
      };
    });

    return NextResponse.json({
      success: true,
      data: {
        activeWorkspaceTenantId: caller.workspaceTenantId,
        isWorkspaceSwitched: caller.isWorkspaceSwitched,
        primaryHqTenantId: PRIMARY_HQ_TENANT_ID,
        primaryCompanyGroupId: PRIMARY_COMPANY_GROUP_ID,
        tenants: items,
      },
    });
  } catch (e: any) {
    console.error("HQ tenants GET error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;
    if (!caller.isDevSuperAdmin) {
      return apiFail(
        "플랫폼 수퍼어드민(Lv.6)만 신규 기업 분양 및 지점 개설을 실행할 수 있습니다.",
        403
      );
    }

    const body = await req.json();
    const action = String(body?.action || "").toUpperCase();
    const supabaseAdmin = getSupabaseAdmin();
    const nowIso = new Date().toISOString();

    // 1. 외부 기업 본부 홈(/hq) 분양 개설 (독립 테넌트 + 화이트라벨 설정 + 최초 대표 계정 원스톱 생성)
    if (action === "PROVISION_EXTERNAL_HQ") {
      const companyName = String(body?.company_name || "").trim();
      if (!companyName) {
        return apiFail("분양할 회사명을 입력해 주세요.");
      }

      const rawCode = String(body?.company_code || "").trim();
      const customDomain = String(body?.custom_domain || "")
        .trim()
        .toLowerCase();
      const workspaceSubtitle =
        String(body?.workspace_subtitle || "").trim() ||
        "올인원 그룹웨어 · HR 워크스페이스";
      const phone = String(body?.phone || "").trim();
      const address = String(body?.address || "").trim();
      const businessRegNo = String(body?.business_reg_no || "").trim();
      const logoImageUrl = body?.logo_image_url
        ? String(body.logo_image_url).trim()
        : null;

      const enabledModules: HqEnabledModules =
        body?.enabled_modules && typeof body.enabled_modules === "object"
          ? {
              ...DEFAULT_EXTERNAL_ENABLED_MODULES,
              ...body.enabled_modules,
            }
          : { ...DEFAULT_EXTERNAL_ENABLED_MODULES };

      const ceoName = String(body?.ceo_name || "").trim();
      const ceoPhoneClean = String(body?.ceo_phone || "").replace(/[^0-9]/g, "");
      const ceoPassword = String(body?.ceo_password || "").trim();
      const ceoEmailInput = String(body?.ceo_email || "").trim();
      const shouldCreateCeo = Boolean(ceoName || ceoPhoneClean || ceoPassword);

      // [사전 검증 1] 기존 테넌트 코드/도메인 충돌 검사 및 이전 실패로 남은 빈(0명) 고아 테넌트 자동 복구 감지
      const [existingTenantsRes, allInstRes, existingSettingsRes] =
        await Promise.all([
          supabaseAdmin.from("academy_tenant").select("*"),
          supabaseAdmin.from("instructor").select("instructor_id, tenant_id"),
          supabaseAdmin
            .from("hq_company_settings")
            .select("setting_key, company_code"),
        ]);

      const totalInstByTenant = new Map<string, number>();
      (allInstRes.data || []).forEach((r: any) => {
        const tid = r?.tenant_id ? String(r.tenant_id) : "";
        if (!tid) return;
        totalInstByTenant.set(tid, (totalInstByTenant.get(tid) || 0) + 1);
      });

      const tenantByLowerCode = new Map<string, any>();
      const tenantByLowerDomain = new Map<string, any>();
      const usedCodes = new Set<string>();

      (existingTenantsRes.data || []).forEach((t: any) => {
        const c = String(t?.company_code || "").trim().toLowerCase();
        if (c) {
          tenantByLowerCode.set(c, t);
          usedCodes.add(c);
        }
        const d = String(t?.custom_domain || "").trim().toLowerCase();
        if (d) {
          tenantByLowerDomain.set(d, t);
        }
      });

      (existingSettingsRes.data || []).forEach((s: any) => {
        const c = String(s?.company_code || "").trim().toLowerCase();
        if (c) usedCodes.add(c);
      });

      let reusedOrphanTenantId: string | null = null;
      let companyCode = rawCode;

      if (rawCode) {
        const matched = tenantByLowerCode.get(rawCode.toLowerCase());
        if (matched) {
          const matchedId = String(matched.tenant_id || "");
          const matchedType = String(matched.tenant_type || "").toUpperCase();
          const matchedMembers = totalInstByTenant.get(matchedId) || 0;
          const sameName =
            String(matched.name || "").trim().toLowerCase() ===
            companyName.toLowerCase();
          const isOrphanExternal =
            !PROTECTED_PRIMARY_TENANT_IDS.has(matchedId.toLowerCase()) &&
            matchedType === "EXTERNAL_HQ" &&
            matchedMembers === 0 &&
            (sameName || Boolean(matched.ceo_name));

          if (isOrphanExternal) {
            reusedOrphanTenantId = matchedId;
          } else {
            return apiFail(
              `이미 [${
                matched.name || "기존 워크스페이스"
              }]에서 사용 중인 회사 고유 코드(${rawCode})입니다. 다른 코드를 입력하거나 비워두시면 자동 생성됩니다.`,
              400
            );
          }
        }
      } else {
        companyCode = generateCompanyCode(companyName);
        for (let attempt = 0; attempt < 15; attempt++) {
          if (!usedCodes.has(companyCode.toLowerCase())) break;
          companyCode = generateCompanyCode(companyName);
        }
      }

      if (customDomain) {
        const domOwner = tenantByLowerDomain.get(customDomain);
        if (
          domOwner &&
          String(domOwner.tenant_id || "") !== (reusedOrphanTenantId || "")
        ) {
          return apiFail(
            `이미 [${
              domOwner.name || "기존 워크스페이스"
            }]에서 사용 중인 전용 도메인(${customDomain})입니다.`,
            400
          );
        }
      }

      // [사전 검증 2] 대표자 계정 생성 요청 시, 테넌트 DB 행을 쓰기 전에 휴대폰·이메일 중복 및 Auth 생성을 먼저 수행
      let createdCeoId: string | null = null;
      let formattedCeoPhone = "";
      let ceoDisplayEmail = "";

      if (shouldCreateCeo) {
        if (
          !ceoName ||
          !/^010\d{8}$/.test(ceoPhoneClean) ||
          ceoPassword.length < 6
        ) {
          return apiFail(
            "최초 대표자 계정을 함께 생성하려면 대표자 성명, 휴대폰 번호(010 11자리), 초기 비밀번호(6자리 이상)를 모두 입력해 주세요."
          );
        }
        if (await isPhoneAlreadyRegistered(supabaseAdmin, ceoPhoneClean)) {
          return apiFail(
            "입력하신 대표자 휴대폰 번호는 이미 시스템에 등록된 계정입니다. 다른 휴대폰 번호를 입력하거나, 대표자 입력란을 비워 워크스페이스를 먼저 개설해 주세요."
          );
        }
        if (ceoEmailInput) {
          const { data: dupEmailRows } = await supabaseAdmin
            .from("instructor")
            .select("instructor_id, name")
            .ilike("email", ceoEmailInput)
            .limit(1);
          if (Array.isArray(dupEmailRows) && dupEmailRows.length > 0) {
            return apiFail(
              `입력하신 표시 이메일(${ceoEmailInput})은 이미 다른 계정에서 사용 중입니다.`
            );
          }
        }

        formattedCeoPhone = `${ceoPhoneClean.slice(0, 3)}-${ceoPhoneClean.slice(
          3,
          7
        )}-${ceoPhoneClean.slice(7, 11)}`;
        const authEmail = buildHqVirtualEmail(ceoPhoneClean);
        ceoDisplayEmail = ceoEmailInput || authEmail;

        const { data: authRes, error: authErr } =
          await supabaseAdmin.auth.admin.createUser({
            email: authEmail,
            password: ceoPassword,
            email_confirm: true,
          });

        if (authErr || !authRes?.user?.id) {
          const msg = String(authErr?.message || "");
          if (/already|registered|exists/i.test(msg)) {
            return apiFail(
              `입력하신 대표자 휴대폰 번호(${formattedCeoPhone})는 이미 인증 계정이 존재합니다. 다른 휴대폰 번호를 입력하거나, 대표자 입력란을 비워 개설 후 임직원 가입 링크로 합류해 주세요.`,
              400
            );
          }
          return apiFail(`대표자 로그인 계정 생성 실패: ${msg}`, 400);
        }

        createdCeoId = authRes.user.id;
      }

      const newTenantId = reusedOrphanTenantId || randomUUID();
      const isInsertedNewTenant = !reusedOrphanTenantId;
      const settingKey = scopedHqSettingKey("MAIN", newTenantId);

      const rollbackProvision = async () => {
        if (createdCeoId) {
          await supabaseAdmin
            .from("hq_member_profile")
            .delete()
            .eq("instructor_id", createdCeoId)
            .then(
              () => {},
              () => {}
            );
          await supabaseAdmin
            .from("instructor")
            .delete()
            .eq("instructor_id", createdCeoId)
            .then(
              () => {},
              () => {}
            );
          await supabaseAdmin.auth.admin
            .deleteUser(createdCeoId)
            .catch(() => {});
        }
        if (isInsertedNewTenant) {
          await supabaseAdmin
            .from("hq_company_settings")
            .delete()
            .eq("setting_key", settingKey)
            .then(
              () => {},
              () => {}
            );
          await supabaseAdmin
            .from("academy_tenant")
            .delete()
            .eq("tenant_id", newTenantId)
            .then(
              () => {},
              () => {}
            );
        }
      };

      const baseTenantRow: Record<string, any> = {
        tenant_id: newTenantId,
        name: companyName,
        tenant_type: "EXTERNAL_HQ",
        ceo_name: ceoName || null,
        phone: phone || null,
        address: address || null,
        business_number: businessRegNo || null,
        logo_url: logoImageUrl,
        status: "ACTIVE",
      };
      const fullTenantRow: Record<string, any> = {
        ...baseTenantRow,
        company_group_id: newTenantId,
        company_code: companyCode,
        custom_domain: customDomain || null,
        workspace_subtitle: workspaceSubtitle,
        enabled_modules: enabledModules,
      };

      let insTenant = reusedOrphanTenantId
        ? await supabaseAdmin
            .from("academy_tenant")
            .update(fullTenantRow)
            .eq("tenant_id", newTenantId)
            .select("*")
            .single()
        : await supabaseAdmin
            .from("academy_tenant")
            .insert(fullTenantRow)
            .select("*")
            .single();

      // 자동 생성 코드가 동시성 레이스로 충돌한 경우 1회 재발급 재시도
      if (
        insTenant.error &&
        !reusedOrphanTenantId &&
        !rawCode &&
        isUniqueConstraintError(
          insTenant.error,
          "idx_academy_tenant_company_code_uniq"
        )
      ) {
        companyCode = generateCompanyCode(companyName);
        fullTenantRow.company_code = companyCode;
        insTenant = await supabaseAdmin
          .from("academy_tenant")
          .insert(fullTenantRow)
          .select("*")
          .single();
      }

      if (insTenant.error && isMissingHqColumnError(insTenant.error)) {
        insTenant = reusedOrphanTenantId
          ? await supabaseAdmin
              .from("academy_tenant")
              .update(baseTenantRow)
              .eq("tenant_id", newTenantId)
              .select("*")
              .single()
          : await supabaseAdmin
              .from("academy_tenant")
              .insert(baseTenantRow)
              .select("*")
              .single();
      }

      if (insTenant.error || !insTenant.data) {
        await rollbackProvision();
        if (
          isUniqueConstraintError(
            insTenant.error,
            "idx_academy_tenant_company_code_uniq"
          )
        ) {
          return apiFail(
            `이미 사용 중인 회사 고유 코드(${companyCode})입니다. 다른 코드를 입력하거나 비워두시면 자동 생성됩니다.`,
            400
          );
        }
        if (
          isUniqueConstraintError(
            insTenant.error,
            "idx_academy_tenant_custom_domain_uniq"
          )
        ) {
          return apiFail(
            `이미 사용 중인 전용 도메인(${customDomain})입니다.`,
            400
          );
        }
        return apiFail(
          `외부 기업 테넌트 생성 실패: ${insTenant.error?.message || ""}`,
          500
        );
      }

      const initialSettings = buildExternalDefaultCompanySettings({
        companyName,
        companyCode,
        ceoName: ceoName || undefined,
        phone,
        address,
        businessRegNo,
        logoImageUrl,
        workspaceSubtitle,
        enabledModules,
      });

      const fallbackPath = scopedHqStoragePath(
        SETTINGS_STORAGE_FALLBACK_PATH,
        newTenantId
      );

      const { error: settingsErr } = await supabaseAdmin
        .from("hq_company_settings")
        .upsert(
          {
            setting_key: settingKey,
            company_name: initialSettings.company_name,
            company_code: initialSettings.company_code,
            ceo_names: initialSettings.ceo_names,
            phone: initialSettings.phone,
            founded_date: initialSettings.founded_date,
            address: initialSettings.address,
            business_reg_no: initialSettings.business_reg_no || null,
            corp_reg_no: null,
            cover_image_url: null,
            logo_image_url: initialSettings.logo_image_url,
            seals_json: [],
            holidays_json: initialSettings.holidays_by_year,
            holiday_groups_json: [],
            affiliates_json: [],
            extra_settings: initialSettings.extra_settings,
            updated_by: `${caller.name} (분양 개설)`,
            updated_at: nowIso,
          },
          { onConflict: "setting_key" }
        );

      if (settingsErr && !isMissingHqTableError(settingsErr)) {
        await rollbackProvision();
        return apiFail(`기업 초기 환경설정 생성 실패: ${settingsErr.message}`, 500);
      }

      if (fallbackPath) {
        const bytes = new TextEncoder().encode(
          JSON.stringify(initialSettings, null, 2)
        );
        await supabaseAdmin.storage
          .from(SETTINGS_STORAGE_BUCKET)
          .upload(fallbackPath, bytes, {
            contentType: "application/json",
            upsert: true,
          })
          .catch(() => {});
      }

      if (shouldCreateCeo && createdCeoId) {
        const today = nowIso.slice(0, 10);
        const empNo = await generateEmployeeNoByPolicy(
          supabaseAdmin,
          initialSettings,
          "임원",
          today,
          createdCeoId,
          newTenantId
        );

        const { error: instErr } = await supabaseAdmin
          .from("instructor")
          .insert({
            instructor_id: createdCeoId,
            login_id: ceoPhoneClean,
            name: ceoName,
            email: ceoDisplayEmail,
            phone: formattedCeoPhone,
            position: "본사 임직원",
            chat_position: "대표이사",
            role: "ADMIN",
            tenant_id: newTenantId,
            department: "대표",
            status: "재직",
          });

        if (instErr) {
          await rollbackProvision();
          return apiFail(`대표자 구성원 등록 실패: ${instErr.message}`, 500);
        }

        const profPayload: Record<string, any> = {
          instructor_id: createdCeoId,
          tenant_id: newTenantId,
          employee_no: empNo,
          department: "대표",
          rank_code: "CEO",
          job_title: "대표이사",
          is_dept_head: true,
          is_hr_admin: true,
          employment_type: "임원",
          work_status: "재직",
          hire_date: today,
          annual_leave_total: 15,
          annual_leave_used: 0,
          account_holder: ceoName,
          profile_extra: {
            hr_effective_date: today,
            hr_position: "대표이사",
            org_assignments: [
              {
                id: `org-asg-${Date.now()}`,
                org_name: "대표",
                is_primary: true,
                is_leader: true,
                title: "대표이사",
              },
            ],
          },
          updated_at: nowIso,
        };

        const profRes = await supabaseAdmin
          .from("hq_member_profile")
          .upsert(profPayload, { onConflict: "instructor_id" });
        if (profRes.error && isMissingHqColumnError(profRes.error)) {
          const { tenant_id: _t, ...legacyProf } = profPayload;
          void _t;
          await supabaseAdmin
            .from("hq_member_profile")
            .upsert(legacyProf, { onConflict: "instructor_id" });
        }
      }

      invalidateHqCallerCache();
      await appendHqAuditLog(supabaseAdmin, req, {
        activity_type: "권한 변경",
        user_id: caller.userId,
        user_name: caller.name,
        user_email: caller.email,
        department: caller.department,
        event_type: "생성",
        info_type: "회사설정",
        description: `외부 분양 기업 개설: ${companyName} (코드: ${companyCode})`,
      }).catch(() => {});

      return NextResponse.json({
        success: true,
        data: {
          tenant_id: newTenantId,
          company_name: companyName,
          company_code: companyCode,
          ceo_instructor_id: createdCeoId,
          reused_orphan: Boolean(reusedOrphanTenantId),
        },
      });
    }

    // 2. 로지카 직영 분원(DIRECT) 또는 가맹 학원(FRANCHISE) 개설
    if (action === "CREATE_ACADEMY_BRANCH") {
      const branchName = String(body?.name || "").trim();
      if (!branchName) return apiFail("지점명을 입력해 주세요.");

      const branchType =
        String(body?.tenant_type || "DIRECT").toUpperCase() === "FRANCHISE"
          ? "FRANCHISE"
          : "DIRECT";
      const newTenantId = randomUUID();
      const groupId =
        branchType === "DIRECT" ? PRIMARY_COMPANY_GROUP_ID : newTenantId;

      const baseRow: Record<string, any> = {
        tenant_id: newTenantId,
        name: branchName,
        tenant_type: branchType,
        ceo_name: String(body?.ceo_name || "").trim() || null,
        phone: String(body?.phone || "").trim() || null,
        address: String(body?.address || "").trim() || null,
        business_number: String(body?.business_number || "").trim() || null,
        status: "ACTIVE",
      };
      const extRow: Record<string, any> = {
        ...baseRow,
        company_group_id: groupId,
      };

      let ins = await supabaseAdmin
        .from("academy_tenant")
        .insert(extRow)
        .select("*")
        .single();
      if (ins.error && isMissingHqColumnError(ins.error)) {
        ins = await supabaseAdmin
          .from("academy_tenant")
          .insert(baseRow)
          .select("*")
          .single();
      }
      if (ins.error) {
        return apiFail(`지점 개설 실패: ${ins.error.message}`, 500);
      }

      invalidateHqCallerCache();
      return NextResponse.json({
        success: true,
        data: {
          tenant_id: newTenantId,
          name: branchName,
          tenant_type: branchType,
          company_group_id: groupId,
        },
      });
    }

    // 3. 외부 분양 기업(EXTERNAL_HQ) 대표자(CEO) 계정 신규 발급 또는 비밀번호·연락처 재설정
    if (action === "UPSERT_EXTERNAL_CEO") {
      const targetTenantId = String(body?.tenant_id || "").trim();
      const ceoName = String(body?.ceo_name || "").trim();
      const ceoPhoneClean = String(body?.ceo_phone || "").replace(/[^0-9]/g, "");
      const ceoPassword = String(body?.ceo_password || "").trim();
      const ceoEmailInput = String(body?.ceo_email || "").trim();

      if (!targetTenantId) {
        return apiFail("대상 기업 테넌트 ID가 필요합니다.");
      }
      if (PROTECTED_PRIMARY_TENANT_IDS.has(targetTenantId.toLowerCase())) {
        return apiFail(
          "모기업 본사 대표 계정은 본 메뉴가 아닌 구성원 관리에서 변경해 주세요.",
          403
        );
      }
      if (!ceoName || !/^010\d{8}$/.test(ceoPhoneClean) || ceoPassword.length < 6) {
        return apiFail(
          "대표자 성명, 휴대폰 번호(010 11자리), 비밀번호(6자리 이상)를 모두 입력해 주세요."
        );
      }

      const { data: targetRaw } = await supabaseAdmin
        .from("academy_tenant")
        .select("*")
        .eq("tenant_id", targetTenantId)
        .maybeSingle();

      if (!targetRaw) {
        return apiFail("대상 기업 테넌트를 찾을 수 없습니다.", 404);
      }
      const targetNorm = normalizeTenantRow(targetRaw as RawTenantRow);
      if (!targetNorm.isExternalHq) {
        return apiFail("외부 분양 기업(EXTERNAL_HQ) 전용 기능입니다.", 400);
      }

      const formattedPhone = `${ceoPhoneClean.slice(0, 3)}-${ceoPhoneClean.slice(
        3,
        7
      )}-${ceoPhoneClean.slice(7, 11)}`;
      const authEmail = buildHqVirtualEmail(ceoPhoneClean);
      const displayEmail = ceoEmailInput || authEmail;

      // 휴대폰 번호가 이미 instructor 원장에 있는지 확인
      const { data: matchedInsts } = await supabaseAdmin
        .from("instructor")
        .select("instructor_id, name, tenant_id, email, phone, login_id")
        .or(
          `login_id.eq.${ceoPhoneClean},phone.eq.${formattedPhone},phone.eq.${ceoPhoneClean},email.ilike.${authEmail}`
        );

      const sameTenantInst = (matchedInsts || []).find(
        (m: any) =>
          String(m?.tenant_id || "").toLowerCase() ===
          targetTenantId.toLowerCase()
      );
      const otherTenantInst = (matchedInsts || []).find(
        (m: any) =>
          String(m?.tenant_id || "").toLowerCase() !==
          targetTenantId.toLowerCase()
      );

      if (!sameTenantInst && otherTenantInst) {
        const { data: otherT } = await supabaseAdmin
          .from("academy_tenant")
          .select("name")
          .eq("tenant_id", otherTenantInst.tenant_id)
          .maybeSingle();
        return apiFail(
          `입력하신 휴대폰 번호(${formattedPhone})는 이미 [${
            otherT?.name || "타 워크스페이스"
          }]의 '${otherTenantInst.name}' 계정에서 사용 중입니다. 다른 휴대폰 번호를 입력해 주세요.`,
          400
        );
      }

      const { settings: curSettings } = await readCompanySettingsServer(
        supabaseAdmin,
        {
          tenantId: targetTenantId,
          isExternalHq: true,
        }
      );
      const today = nowIso.slice(0, 10);
      let ceoUid = sameTenantInst ? String(sameTenantInst.instructor_id) : "";
      let mode: "CREATED" | "UPDATED" = sameTenantInst ? "UPDATED" : "CREATED";

      if (sameTenantInst && ceoUid) {
        const { error: updAuthErr } =
          await supabaseAdmin.auth.admin.updateUserById(ceoUid, {
            email: authEmail,
            password: ceoPassword,
            email_confirm: true,
          });
        if (updAuthErr) {
          return apiFail(
            `대표자 인증 비밀번호 재설정 실패: ${updAuthErr.message}`,
            500
          );
        }

        const { error: updInstErr } = await supabaseAdmin
          .from("instructor")
          .update({
            login_id: ceoPhoneClean,
            name: ceoName,
            email: displayEmail,
            phone: formattedPhone,
            position: "본사 임직원",
            chat_position: "대표이사",
            role: "ADMIN",
            department: "대표",
            status: "재직",
          })
          .eq("instructor_id", ceoUid);

        if (updInstErr) {
          return apiFail(
            `대표자 구성원 정보 갱신 실패: ${updInstErr.message}`,
            500
          );
        }
      } else {
        // 신규 생성 시도 (만약 과거 중도 실패로 @1000math.com Auth 유저만 남아있다면 안전하게 재연결)
        const { data: createdAuth, error: createAuthErr } =
          await supabaseAdmin.auth.admin.createUser({
            email: authEmail,
            password: ceoPassword,
            email_confirm: true,
          });

        if (createAuthErr || !createdAuth?.user?.id) {
          const errMsg = String(createAuthErr?.message || "");
          if (/already|registered|exists/i.test(errMsg)) {
            const { data: listData } =
              await supabaseAdmin.auth.admin.listUsers({
                page: 1,
                perPage: 1000,
              });
            const orphanAuth = (listData?.users || []).find(
              (u) =>
                String(u.email || "").toLowerCase() === authEmail.toLowerCase()
            );
            if (!orphanAuth?.id) {
              return apiFail(
                `이미 인증 시스템에 등록된 번호이나 계정을 찾지 못했습니다: ${errMsg}`,
                400
              );
            }
            const { error: reuseErr } =
              await supabaseAdmin.auth.admin.updateUserById(orphanAuth.id, {
                password: ceoPassword,
                email_confirm: true,
              });
            if (reuseErr) {
              return apiFail(
                `기존 인증 계정 비밀번호 갱신 실패: ${reuseErr.message}`,
                500
              );
            }
            ceoUid = orphanAuth.id;
          } else {
            return apiFail(`대표자 로그인 계정 생성 실패: ${errMsg}`, 400);
          }
        } else {
          ceoUid = createdAuth.user.id;
        }

        const { error: insInstErr } = await supabaseAdmin
          .from("instructor")
          .insert({
            instructor_id: ceoUid,
            login_id: ceoPhoneClean,
            name: ceoName,
            email: displayEmail,
            phone: formattedPhone,
            position: "본사 임직원",
            chat_position: "대표이사",
            role: "ADMIN",
            tenant_id: targetTenantId,
            department: "대표",
            status: "재직",
          });

        if (insInstErr) {
          if (createdAuth?.user?.id) {
            await supabaseAdmin.auth.admin
              .deleteUser(createdAuth.user.id)
              .catch(() => {});
          }
          return apiFail(
            `대표자 구성원 등록 실패: ${insInstErr.message}`,
            500
          );
        }
      }

      const empNo = await generateEmployeeNoByPolicy(
        supabaseAdmin,
        curSettings,
        "임원",
        today,
        ceoUid,
        targetTenantId
      );

      const profPayload: Record<string, any> = {
        instructor_id: ceoUid,
        tenant_id: targetTenantId,
        employee_no: empNo,
        department: "대표",
        rank_code: "CEO",
        job_title: "대표이사",
        is_dept_head: true,
        is_hr_admin: true,
        employment_type: "임원",
        work_status: "재직",
        hire_date: today,
        annual_leave_total: 15,
        annual_leave_used: 0,
        account_holder: ceoName,
        profile_extra: {
          hr_effective_date: today,
          hr_position: "대표이사",
          org_assignments: [
            {
              id: `org-asg-${Date.now()}`,
              org_name: "대표",
              is_primary: true,
              is_leader: true,
              title: "대표이사",
            },
          ],
        },
        updated_at: nowIso,
      };

      const profRes = await supabaseAdmin
        .from("hq_member_profile")
        .upsert(profPayload, { onConflict: "instructor_id" });
      if (profRes.error && isMissingHqColumnError(profRes.error)) {
        const { tenant_id: _t, ...legacyProf } = profPayload;
        void _t;
        await supabaseAdmin
          .from("hq_member_profile")
          .upsert(legacyProf, { onConflict: "instructor_id" });
      }

      // academy_tenant 및 회사설정의 대표자명 동기화 + 로그인 실패 잠금 해제
      await supabaseAdmin
        .from("academy_tenant")
        .update({ ceo_name: ceoName })
        .eq("tenant_id", targetTenantId)
        .then(
          () => {},
          () => {}
        );

      const settingKey = scopedHqSettingKey("MAIN", targetTenantId);
      await supabaseAdmin
        .from("hq_company_settings")
        .update({
          ceo_names: [ceoName],
          updated_by: `${caller.name} (대표계정 발급)`,
          updated_at: nowIso,
        })
        .eq("setting_key", settingKey)
        .then(
          () => {},
          () => {}
        );

      await patchLoginAttemptRecordAtomic(supabaseAdmin, ceoPhoneClean, null).catch(
        () => {}
      );

      invalidateHqCallerCache();
      await appendHqAuditLog(supabaseAdmin, req, {
        activity_type: "권한 변경",
        user_id: caller.userId,
        user_name: caller.name,
        user_email: caller.email,
        department: caller.department,
        event_type: mode === "CREATED" ? "생성" : "수정",
        info_type: "계정",
        description: `외부 기업(${targetNorm.name}) 대표자 계정 ${
          mode === "CREATED" ? "발급" : "비밀번호 재설정"
        }: ${ceoName} (${formattedPhone})`,
      }).catch(() => {});

      return NextResponse.json({
        success: true,
        data: {
          mode,
          instructor_id: ceoUid,
          ceo_name: ceoName,
          ceo_phone: formattedPhone,
        },
      });
    }

    return apiFail("지원하지 않는 요청입니다.");
  } catch (e: any) {
    console.error("HQ tenants POST error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;
    if (!caller.isDevSuperAdmin) {
      return apiFail("플랫폼 수퍼어드민(Lv.6)만 수정할 수 있습니다.", 403);
    }

    const body = await req.json();
    const targetTenantId = String(body?.tenant_id || "").trim();
    if (!targetTenantId) return apiFail("대상 테넌트 ID가 없습니다.");

    const supabaseAdmin = getSupabaseAdmin();
    const { data: existing } = await supabaseAdmin
      .from("academy_tenant")
      .select("*")
      .eq("tenant_id", targetTenantId)
      .maybeSingle();

    if (!existing) return apiFail("대상 테넌트를 찾을 수 없습니다.", 404);
    const norm = normalizeTenantRow(existing as RawTenantRow);

    const tenantPatch: Record<string, any> = {};
    if (body.name !== undefined) tenantPatch.name = String(body.name).trim();
    if (body.company_code !== undefined) {
      tenantPatch.company_code = String(body.company_code).trim() || null;
    }
    if (body.custom_domain !== undefined) {
      tenantPatch.custom_domain =
        String(body.custom_domain).trim().toLowerCase() || null;
    }
    if (body.workspace_subtitle !== undefined) {
      tenantPatch.workspace_subtitle =
        String(body.workspace_subtitle).trim() || null;
    }
    if (body.enabled_modules !== undefined) {
      const prevMods =
        (existing as any)?.enabled_modules &&
        typeof (existing as any).enabled_modules === "object"
          ? (existing as any).enabled_modules
          : {};
      tenantPatch.enabled_modules =
        body.enabled_modules && typeof body.enabled_modules === "object"
          ? { ...prevMods, ...body.enabled_modules }
          : body.enabled_modules;
    }
    if (body.share_primary_chat_group !== undefined && !norm.isPrimaryHq) {
      tenantPatch.company_group_id = body.share_primary_chat_group
        ? PRIMARY_COMPANY_GROUP_ID
        : targetTenantId;
    }

    if (Object.keys(tenantPatch).length > 0) {
      const upd = await supabaseAdmin
        .from("academy_tenant")
        .update(tenantPatch)
        .eq("tenant_id", targetTenantId);
      if (upd.error && !isMissingHqColumnError(upd.error)) {
        if (
          isUniqueConstraintError(
            upd.error,
            "idx_academy_tenant_company_code_uniq"
          )
        ) {
          return apiFail(
            `이미 다른 기업에서 사용 중인 회사 고유 코드(${tenantPatch.company_code})입니다.`,
            400
          );
        }
        if (
          isUniqueConstraintError(
            upd.error,
            "idx_academy_tenant_custom_domain_uniq"
          )
        ) {
          return apiFail(
            `이미 다른 기업에서 사용 중인 전용 도메인(${tenantPatch.custom_domain})입니다.`,
            400
          );
        }
        return apiFail(`테넌트 수정 실패: ${upd.error.message}`, 500);
      }
    }

    // HQ / EXTERNAL_HQ인 경우 hq_company_settings(MAIN / t:{id}:MAIN)도 즉시 동기화
    if (norm.isAnyHqWorkspace) {
      const { settings: cur } = await readCompanySettingsServer(supabaseAdmin, {
        tenantId: targetTenantId,
        isExternalHq: norm.isExternalHq,
      });
      const nextExtra = {
        ...cur.extra_settings,
        ...(body.workspace_subtitle !== undefined
          ? { workspace_subtitle: String(body.workspace_subtitle).trim() }
          : {}),
        ...(body.enabled_modules && typeof body.enabled_modules === "object"
          ? {
              enabled_modules: {
                ...(cur.extra_settings?.enabled_modules || {}),
                ...body.enabled_modules,
              },
            }
          : {}),
      };
      const settingKey = scopedHqSettingKey("MAIN", targetTenantId);
      await supabaseAdmin
        .from("hq_company_settings")
        .upsert(
          {
            setting_key: settingKey,
            company_name:
              body.name !== undefined
                ? String(body.name).trim() || cur.company_name
                : cur.company_name,
            company_code:
              body.company_code !== undefined
                ? String(body.company_code).trim() || cur.company_code
                : cur.company_code,
            ceo_names: cur.ceo_names,
            phone: cur.phone,
            founded_date: cur.founded_date || null,
            address: cur.address,
            business_reg_no: cur.business_reg_no || null,
            corp_reg_no: cur.corp_reg_no || null,
            cover_image_url: cur.cover_image_url,
            logo_image_url: cur.logo_image_url,
            seals_json: cur.seals,
            holidays_json: cur.holidays_by_year,
            holiday_groups_json: cur.holiday_groups,
            affiliates_json: cur.affiliates,
            extra_settings: nextExtra,
            updated_by: `${caller.name} (플랫폼 설정)`,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "setting_key" }
        );
    }

    invalidateHqCallerCache();
    return NextResponse.json({ success: true });
  } catch (e: any) {
    console.error("HQ tenants PATCH error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;
    if (!caller.isDevSuperAdmin) {
      return apiFail(
        "플랫폼 수퍼어드민(Lv.6)만 기업·지점 워크스페이스를 삭제할 수 있습니다.",
        403
      );
    }

    const url = new URL(req.url);
    let targetTenantId = String(url.searchParams.get("tenant_id") || "").trim();
    let force = url.searchParams.get("force") === "true";

    if (!targetTenantId) {
      const body = await req.json().catch(() => ({}));
      targetTenantId = String(body?.tenant_id || "").trim();
      if (body?.force === true) force = true;
    }

    if (!targetTenantId) {
      return apiFail("삭제할 테넌트 ID가 필요합니다.");
    }
    if (PROTECTED_PRIMARY_TENANT_IDS.has(targetTenantId.toLowerCase())) {
      return apiFail(
        "모기업 본사 및 직영 본원 테넌트는 시스템 보호 대상이므로 삭제할 수 없습니다.",
        403
      );
    }

    const supabaseAdmin = getSupabaseAdmin();
    const { data: existing } = await supabaseAdmin
      .from("academy_tenant")
      .select("*")
      .eq("tenant_id", targetTenantId)
      .maybeSingle();

    if (!existing) {
      return apiFail("이미 삭제되었거나 존재하지 않는 테넌트입니다.", 404);
    }

    const norm = normalizeTenantRow(existing as RawTenantRow);
    const { data: tenantMembers } = await supabaseAdmin
      .from("instructor")
      .select("instructor_id, name, status")
      .eq("tenant_id", targetTenantId);

    const members = Array.isArray(tenantMembers) ? tenantMembers : [];
    if (members.length > 0 && !force) {
      return apiFail(
        `[${norm.name}]에 소속된 계정(${members.length}명)이 있어 기본 삭제가 차단되었습니다. 강제 회수 삭제를 확인해 주세요.`,
        400
      );
    }

    // force=true 인 외부 분양 기업 삭제 시 소속 전용 계정(본인 수퍼어드민 제외)도 함께 회수 정리
    if (members.length > 0 && force) {
      if (!norm.isExternalHq && members.length > 0) {
        return apiFail(
          `학원 지점([${norm.name}])에는 교직원(${members.length}명)이 배정되어 있어 삭제할 수 없습니다. 먼저 교직원 소속을 이동해 주세요.`,
          400
        );
      }
      for (const m of members) {
        const mid = String(m.instructor_id || "");
        if (!mid || mid === caller.userId) continue;
        await supabaseAdmin
          .from("hq_member_profile")
          .delete()
          .eq("instructor_id", mid)
          .then(
            () => {},
            () => {}
          );
        await supabaseAdmin
          .from("instructor")
          .delete()
          .eq("instructor_id", mid)
          .then(
            () => {},
            () => {}
          );
        await supabaseAdmin.auth.admin.deleteUser(mid).catch(() => {});
      }
    }

    // 테넌트 스코프 KV 및 회사 환경설정(t:{id}:MAIN, t:{id}:*, g:{id}:*) 일괄 정리
    await supabaseAdmin
      .from("hq_company_settings")
      .delete()
      .like("setting_key", `t:${targetTenantId}:%`)
      .then(
        () => {},
        () => {}
      );
    await supabaseAdmin
      .from("hq_company_settings")
      .delete()
      .like("setting_key", `g:${targetTenantId}:%`)
      .then(
        () => {},
        () => {}
      );

    const fallbackPath = scopedHqStoragePath(
      SETTINGS_STORAGE_FALLBACK_PATH,
      targetTenantId
    );
    if (fallbackPath) {
      await supabaseAdmin.storage
        .from(SETTINGS_STORAGE_BUCKET)
        .remove([fallbackPath])
        .catch(() => {});
    }

    const delRes = await supabaseAdmin
      .from("academy_tenant")
      .delete()
      .eq("tenant_id", targetTenantId);

    if (delRes.error) {
      return apiFail(`테넌트 삭제 실패: ${delRes.error.message}`, 500);
    }

    invalidateHqCallerCache();
    await appendHqAuditLog(supabaseAdmin, req, {
      activity_type: "권한 변경",
      user_id: caller.userId,
      user_name: caller.name,
      user_email: caller.email,
      department: caller.department,
      event_type: "삭제",
      info_type: "회사설정",
      description: `테넌트 워크스페이스 삭제: ${norm.name} (${targetTenantId})`,
    }).catch(() => {});

    const res = NextResponse.json({
      success: true,
      data: {
        deleted_tenant_id: targetTenantId,
        deleted_name: norm.name,
      },
    });
    if (caller.workspaceTenantId.toLowerCase() === targetTenantId.toLowerCase()) {
      res.cookies.delete(HQ_WORKSPACE_OVERRIDE_COOKIE);
    }
    return res;
  } catch (e: any) {
    console.error("HQ tenants DELETE error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}
