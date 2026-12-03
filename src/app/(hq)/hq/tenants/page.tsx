// src/app/(hq)/hq/tenants/page.tsx
"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useHqShell } from "@/components/hq/HqShellContext";
import {
  hqFetch,
  resolveStoragePublicUrl,
  uploadHqReceiptFile,
} from "@/lib/hq/clientApi";
import { useHqHref } from "@/lib/hq/hqRoutes";
import type { HqEnabledModules } from "@/lib/hq/types";

interface TenantAdminItem {
  tenant_id: string;
  name: string;
  tenant_type: "HQ" | "EXTERNAL_HQ" | "DIRECT" | "FRANCHISE";
  company_group_id: string;
  is_primary_group: boolean;
  company_code: string;
  custom_domain: string;
  workspace_subtitle: string;
  logo_url: string | null;
  ceo_name: string;
  phone: string;
  address: string;
  business_number: string;
  status: string;
  enabled_modules: Required<HqEnabledModules>;
  member_count: number;
}

const PROTECTED_TENANT_IDS = new Set([
  "d59395b0-8c9c-4dd3-9e25-ff569da98abc",
  "1ff4299c-d72b-4d99-97b0-45fee08e3b73",
]);

const MODULE_META: Array<{
  key: keyof HqEnabledModules;
  icon: string;
  label: string;
}> = [
  { key: "publishing", icon: "📚", label: "출판 공정" },
  { key: "editorial", icon: "🧭", label: "집필 스튜디오" },
  { key: "analytics", icon: "📊", label: "진단평가 분석" },
  { key: "contest_db", icon: "📐", label: "사고력 문항DB" },
];

export default function HqTenantsManagementPage() {
  const router = useRouter();
  const hqHref = useHqHref();
  const {
    isDevSuperAdmin,
    workspaceTenantId,
    isWorkspaceSwitched,
    switchWorkspace,
  } = useHqShell();

  const [tenants, setTenants] = useState<TenantAdminItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [copiedLabel, setCopiedLabel] = useState<string | null>(null);

  // 외부 기업 분양 모달
  const [provisionOpen, setProvisionOpen] = useState(false);
  const [companyName, setCompanyName] = useState("");
  const [companyCode, setCompanyCode] = useState("");
  const [workspaceSubtitle, setWorkspaceSubtitle] = useState(
    "올인원 그룹웨어 · HR 워크스페이스"
  );
  const [customDomain, setCustomDomain] = useState("");
  const [logoPath, setLogoPath] = useState<string | null>(null);
  const [uploadingLogo, setUploadingLogo] = useState(false);
  const [preset, setPreset] = useState<"GENERAL" | "PUBLISHING">("GENERAL");
  const [phone, setPhone] = useState("");
  const [bizNo, setBizNo] = useState("");
  const [address, setAddress] = useState("");
  const [ceoName, setCeoName] = useState("");
  const [ceoPhone, setCeoPhone] = useState("");
  const [ceoPassword, setCeoPassword] = useState("");
  const [ceoEmail, setCeoEmail] = useState("");

  // 직영 분원 / 가맹점 개설 모달
  const [branchModalOpen, setBranchModalOpen] = useState(false);
  const [branchType, setBranchType] = useState<"DIRECT" | "FRANCHISE">("DIRECT");
  const [branchName, setBranchName] = useState("");
  const [branchCeo, setBranchCeo] = useState("");
  const [branchPhone, setBranchPhone] = useState("");
  const [branchAddress, setBranchAddress] = useState("");

  // 외부 기업 대표자(CEO) 계정 즉시 발급 / 비밀번호 재설정 모달
  const [ceoModalTarget, setCeoModalTarget] = useState<TenantAdminItem | null>(
    null
  );
  const [targetCeoName, setTargetCeoName] = useState("");
  const [targetCeoPhone, setTargetCeoPhone] = useState("");
  const [targetCeoPw, setTargetCeoPw] = useState("");
  const [targetCeoEmail, setTargetCeoEmail] = useState("");

  const loadTenants = useCallback(async () => {
    setLoading(true);
    try {
      const res = await hqFetch<{
        success: boolean;
        data: { tenants: TenantAdminItem[] };
      }>("/api/hq/tenants");
      setTenants(res.data?.tenants || []);
    } catch (e: any) {
      alert(e?.message || "테넌트 목록을 불러오지 못했습니다.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isDevSuperAdmin) {
      void loadTenants();
    }
  }, [isDevSuperAdmin, loadTenants]);

  const hqWorkspaces = useMemo(
    () =>
      tenants.filter(
        (t) => t.tenant_type === "HQ" || t.tenant_type === "EXTERNAL_HQ"
      ),
    [tenants]
  );

  const academyBranches = useMemo(
    () =>
      tenants.filter(
        (t) => t.tenant_type === "DIRECT" || t.tenant_type === "FRANCHISE"
      ),
    [tenants]
  );

  const copyUrl = async (path: string, label: string) => {
    try {
      const origin =
        typeof window !== "undefined" ? window.location.origin : "";
      await navigator.clipboard.writeText(`${origin}${path}`);
      setCopiedLabel(label);
      setTimeout(() => setCopiedLabel(null), 2200);
    } catch {
      alert("클립보드 복사에 실패했습니다.");
    }
  };

  const handleUploadLogo = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingLogo(true);
    try {
      const uploaded = await uploadHqReceiptFile(file, "hq_company_logo");
      setLogoPath(uploaded);
    } catch (err: any) {
      alert(err?.message || "로고 업로드 실패");
    } finally {
      setUploadingLogo(false);
    }
  };

  const formatPhone = (val: string) => {
    const d = val.replace(/[^0-9]/g, "").slice(0, 11);
    if (d.length < 4) return d;
    if (d.length < 8) return `${d.slice(0, 3)}-${d.slice(3)}`;
    return `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7, 11)}`;
  };

  const handleProvisionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!companyName.trim()) {
      alert("회사명을 입력해 주세요.");
      return;
    }
    setBusy(true);
    try {
      const enabledModules: HqEnabledModules =
        preset === "PUBLISHING"
          ? {
              publishing: true,
              editorial: true,
              analytics: true,
              contest_db: true,
            }
          : {
              publishing: false,
              editorial: false,
              analytics: false,
              contest_db: false,
            };

      const res = await hqFetch<{
        success: boolean;
        data: { company_name: string; company_code: string };
      }>("/api/hq/tenants", {
        method: "POST",
        body: {
          action: "PROVISION_EXTERNAL_HQ",
          company_name: companyName.trim(),
          company_code: companyCode.trim() || undefined,
          workspace_subtitle: workspaceSubtitle.trim(),
          custom_domain: customDomain.trim() || undefined,
          logo_image_url: logoPath,
          enabled_modules: enabledModules,
          phone: phone.trim(),
          business_reg_no: bizNo.trim(),
          address: address.trim(),
          ceo_name: ceoName.trim(),
          ceo_phone: ceoPhone,
          ceo_password: ceoPassword,
          ceo_email: ceoEmail.trim(),
        },
      });

      alert(
        `🎉 [${res.data.company_name}] 독립 기업 워크스페이스 분양이 완료되었습니다!\n회사 코드: ${res.data.company_code}`
      );
      setProvisionOpen(false);
      setCompanyName("");
      setCompanyCode("");
      setCustomDomain("");
      setLogoPath(null);
      setPhone("");
      setBizNo("");
      setAddress("");
      setCeoName("");
      setCeoPhone("");
      setCeoPassword("");
      setCeoEmail("");
      await loadTenants();
    } catch (err: any) {
      alert(err?.message || "기업 분양 개설 실패");
    } finally {
      setBusy(false);
    }
  };

  const handleCreateBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!branchName.trim()) {
      alert("지점명을 입력해 주세요.");
      return;
    }
    setBusy(true);
    try {
      await hqFetch("/api/hq/tenants", {
        method: "POST",
        body: {
          action: "CREATE_ACADEMY_BRANCH",
          name: branchName.trim(),
          tenant_type: branchType,
          ceo_name: branchCeo.trim(),
          phone: branchPhone.trim(),
          address: branchAddress.trim(),
        },
      });
      alert(
        `[${branchName.trim()}] ${
          branchType === "DIRECT" ? "직영 분원" : "가맹 학원"
        }이 등록되었습니다.`
      );
      setBranchModalOpen(false);
      setBranchName("");
      setBranchCeo("");
      setBranchPhone("");
      setBranchAddress("");
      await loadTenants();
    } catch (err: any) {
      alert(err?.message || "지점 등록 실패");
    } finally {
      setBusy(false);
    }
  };

  const handleToggleModule = async (
    item: TenantAdminItem,
    modKey: keyof HqEnabledModules
  ) => {
    const nextVal = !item.enabled_modules[modKey];
    try {
      await hqFetch("/api/hq/tenants", {
        method: "PATCH",
        body: {
          tenant_id: item.tenant_id,
          enabled_modules: {
            ...item.enabled_modules,
            [modKey]: nextVal,
          },
        },
      });
      await loadTenants();
    } catch (err: any) {
      alert(err?.message || "모듈 설정 변경 실패");
    }
  };

  const handleToggleChatGroup = async (item: TenantAdminItem) => {
    const nextShare = !item.is_primary_group;
    const ok = confirm(
      nextShare
        ? `[${item.name}] 지점을 본사·본원 통합 메신저 그룹에 편입할까요?\n편입 시 본사 및 직영 지점과 한 채팅방 초대가 가능해집니다.`
        : `[${item.name}] 지점을 독립 메신저 그룹으로 분리할까요?\n분리 시 본사·타 지점 조직도에서 숨겨지고 자체 구성원끼리만 채팅합니다.`
    );
    if (!ok) return;
    try {
      await hqFetch("/api/hq/tenants", {
        method: "PATCH",
        body: {
          tenant_id: item.tenant_id,
          share_primary_chat_group: nextShare,
        },
      });
      await loadTenants();
    } catch (err: any) {
      alert(err?.message || "채팅 그룹 변경 실패");
    }
  };

  const handleDeleteTenant = async (item: TenantAdminItem) => {
    if (PROTECTED_TENANT_IDS.has(item.tenant_id.toLowerCase())) {
      alert("모기업 본사 및 직영 본원은 삭제할 수 없습니다.");
      return;
    }

    const hasMembers = item.member_count > 0;
    const msg = hasMembers
      ? `⚠️ [${item.name}] 워크스페이스에 재직 구성원 ${item.member_count}명이 있습니다.\n삭제하면 해당 기업의 설정·문서·전용 계정이 모두 영구 회수됩니다.\n정말 삭제하시겠습니까?`
      : `[${item.name}] 워크스페이스(구성원 0명)를 완전히 삭제하시겠습니까?`;

    if (!confirm(msg)) return;

    setBusy(true);
    try {
      const qs = new URLSearchParams({
        tenant_id: item.tenant_id,
        ...(hasMembers ? { force: "true" } : {}),
      });
      await hqFetch(`/api/hq/tenants?${qs.toString()}`, {
        method: "DELETE",
      });

      if (workspaceTenantId.toLowerCase() === item.tenant_id.toLowerCase()) {
        await switchWorkspace(null);
      }
      await loadTenants();
    } catch (err: any) {
      alert(err?.message || "워크스페이스 삭제 실패");
    } finally {
      setBusy(false);
    }
  };

  const openCeoModal = (item: TenantAdminItem) => {
    setCeoModalTarget(item);
    setTargetCeoName(item.ceo_name || "");
    setTargetCeoPhone("");
    setTargetCeoPw("");
    setTargetCeoEmail("");
  };

  const handleUpsertExternalCeo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ceoModalTarget) return;
    setBusy(true);
    try {
      const res = await hqFetch<{
        success: boolean;
        data: { mode: "CREATED" | "UPDATED"; ceo_name: string; ceo_phone: string };
      }>("/api/hq/tenants", {
        method: "POST",
        body: {
          action: "UPSERT_EXTERNAL_CEO",
          tenant_id: ceoModalTarget.tenant_id,
          ceo_name: targetCeoName.trim(),
          ceo_phone: targetCeoPhone,
          ceo_password: targetCeoPw,
          ceo_email: targetCeoEmail.trim(),
        },
      });
      alert(
        res.data.mode === "CREATED"
          ? `👑 [${ceoModalTarget.name}] 대표자 계정이 발급되었습니다!\n로그인 ID: ${res.data.ceo_phone}`
          : `🔑 [${ceoModalTarget.name}] 대표자(${res.data.ceo_phone}) 비밀번호·권한이 재설정되었습니다!`
      );
      setCeoModalTarget(null);
      await loadTenants();
    } catch (err: any) {
      alert(err?.message || "대표자 계정 발급/재설정 실패");
    } finally {
      setBusy(false);
    }
  };

  if (!isDevSuperAdmin) {
    return (
      <div className="p-10 text-center text-sm font-bold text-slate-500">
        플랫폼 개발자 수퍼어드민(Lv.6) 전용 화면입니다.
      </div>
    );
  }

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-6">
      {/* 상단 헤더 */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white rounded-2xl border border-slate-200 p-6 shadow-xs">
        <div>
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-700 text-[11px] font-extrabold mb-2">
            <span>🌐</span>
            <span>Multi-Tenant Platform Console · Lv.6</span>
          </div>
          <h1 className="text-xl font-extrabold text-slate-900">
            기업 본부 분양 · 직영/가맹 지점 그룹 관리
          </h1>
          <p className="text-xs text-slate-500 mt-1">
            단일 서버 위에서 외부 기업에 독립된 그룹웨어(회사명·로고·인사·결재·채팅 완벽 격리)를 분양하고, 직영 분원과의 통합 메신저 경계를 제어합니다.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {isWorkspaceSwitched && (
            <button
              type="button"
              onClick={async () => {
                await switchWorkspace(null);
                router.push(hqHref("/hq"));
              }}
              className="px-3.5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-extrabold shadow-xs"
            >
              ↩ 원래 본사로 복귀
            </button>
          )}
          <button
            type="button"
            onClick={() => setBranchModalOpen(true)}
            className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold shadow-xs"
          >
            + 직영 분원 · 가맹점 추가
          </button>
          <button
            type="button"
            onClick={() => setProvisionOpen(true)}
            className="px-4 py-2.5 rounded-xl bg-brand hover:bg-brand-hover text-white text-xs font-extrabold shadow-xs"
          >
            + 외부 기업 그룹웨어 분양 개설
          </button>
        </div>
      </div>

      {copiedLabel && (
        <div className="px-4 py-2.5 rounded-xl bg-slate-900 text-white text-xs font-bold shadow-md">
          ✓ {copiedLabel} 주소가 클립보드에 복사되었습니다.
        </div>
      )}

      {/* 1. 본부 그룹웨어 워크스페이스 (자사 본사 + 외부 분양 기업) */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-extrabold text-slate-800">
            🏢 본부 홈(/hq) 그룹웨어 워크스페이스 ({hqWorkspaces.length}개 기업)
          </h2>
          <span className="text-[11px] text-slate-400 font-semibold">
            각 기업은 회사명·로고·인사·근태·전자결재·급여·채팅이 100% 독립 격리됩니다
          </span>
        </div>

        {loading ? (
          <div className="p-8 bg-white rounded-2xl border border-slate-200 text-center text-xs font-bold text-slate-400">
            테넌트 정보를 불러오는 중입니다...
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3.5">
            {hqWorkspaces.map((item) => {
              const isCurrent =
                workspaceTenantId.toLowerCase() ===
                item.tenant_id.toLowerCase();
              const logoSrc = resolveStoragePublicUrl(item.logo_url);
              const codeParam = item.company_code || item.tenant_id;

              return (
                <div
                  key={item.tenant_id}
                  className={`bg-white rounded-2xl border p-5 shadow-2xs transition-all ${
                    isCurrent
                      ? "border-brand ring-2 ring-brand/15"
                      : "border-slate-200"
                  }`}
                >
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                    <div className="flex items-start gap-3.5 min-w-0">
                      <div className="w-12 h-12 rounded-2xl bg-slate-900 text-white font-extrabold text-xs flex items-center justify-center shrink-0 overflow-hidden border border-slate-200">
                        {logoSrc ? (
                          <img
                            src={logoSrc}
                            alt={item.name}
                            className="w-full h-full object-cover bg-white"
                          />
                        ) : (
                          <span>
                            {item.name
                              .replace(/^\(주\)|^주식회사|\s+/g, "")
                              .slice(0, 2)}
                          </span>
                        )}
                      </div>
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-base font-extrabold text-slate-900">
                            {item.name}
                          </h3>
                          <span
                            className={`px-2 py-0.5 rounded-md text-[10px] font-extrabold ${
                              item.tenant_type === "HQ"
                                ? "bg-indigo-100 text-indigo-700"
                                : "bg-sky-100 text-sky-700"
                            }`}
                          >
                            {item.tenant_type === "HQ"
                              ? "모기업 본사"
                              : "외부 분양 기업"}
                          </span>
                          <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 text-[10px] font-bold">
                            재직 {item.member_count}명
                          </span>
                          {item.company_code && (
                            <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 text-[10px] font-mono font-bold">
                              코드: {item.company_code}
                            </span>
                          )}
                          {isCurrent && (
                            <span className="px-2 py-0.5 rounded-md bg-emerald-500 text-white text-[10px] font-extrabold">
                              현재 접속 중
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-500 font-medium">
                          {item.workspace_subtitle} · 대표:{" "}
                          {item.ceo_name || "미등록"} ·{" "}
                          {item.is_primary_group
                            ? "💬 직영 분원 통합 채팅 그룹"
                            : "🔒 기업 전용 독립 채팅 격리"}
                        </p>
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          {MODULE_META.map((m) => {
                            const on = item.enabled_modules[m.key];
                            return (
                              <button
                                key={m.key}
                                type="button"
                                onClick={() => void handleToggleModule(item, m.key)}
                                className={`px-2.5 py-1 rounded-lg border text-[11px] font-bold transition-colors ${
                                  on
                                    ? "bg-blue-50 border-blue-200 text-brand"
                                    : "bg-slate-50 border-slate-200 text-slate-400"
                                }`}
                                title="클릭하여 메뉴 노출 ON/OFF 전환"
                              >
                                {m.icon} {m.label}: {on ? "ON" : "OFF"}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() =>
                          void copyUrl(
                            `/hq/login?company=${encodeURIComponent(codeParam)}`,
                            `${item.name} 전용 로그인`
                          )
                        }
                        className="px-3 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-bold text-slate-700"
                      >
                        🔗 로그인 링크
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void copyUrl(
                            `/hq/signup?company=${encodeURIComponent(codeParam)}`,
                            `${item.name} 임직원 가입`
                          )
                        }
                        className="px-3 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-bold text-slate-700"
                      >
                        📨 임직원 가입 링크
                      </button>
                      {item.tenant_type === "EXTERNAL_HQ" && (
                        <button
                          type="button"
                          onClick={() => openCeoModal(item)}
                          className={`px-3 py-2 rounded-xl border text-xs font-extrabold ${
                            item.member_count === 0
                              ? "border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-800"
                              : "border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700"
                          }`}
                        >
                          👑 {item.member_count === 0 ? "대표계정 발급" : "대표계정 재설정"}
                        </button>
                      )}
                      {!isCurrent && (
                        <button
                          type="button"
                          onClick={async () => {
                            await switchWorkspace(
                              item.tenant_type === "HQ" ? null : item.tenant_id,
                              item.name
                            );
                            router.push(hqHref("/hq"));
                          }}
                          className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-extrabold"
                        >
                          🔄 이 기업으로 접속 전환
                        </button>
                      )}
                      {item.tenant_type === "EXTERNAL_HQ" &&
                        !PROTECTED_TENANT_IDS.has(
                          item.tenant_id.toLowerCase()
                        ) && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleDeleteTenant(item)}
                            className="px-3 py-2 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-600 text-xs font-bold disabled:opacity-50"
                            title="분양 기업 회수 및 삭제"
                          >
                            🗑️ 삭제
                          </button>
                        )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 2. 학원 지점 (직영 본원·분원 vs 외부 가맹점) 및 메신저 공유 경계 */}
      <section className="space-y-3 pt-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-extrabold text-slate-800">
            🏫 학원 지점 및 사내 메신저 공유 경계 ({academyBranches.length}개 지점)
          </h2>
          <span className="text-[11px] text-slate-400 font-semibold">
            직영 분원은 본사·본원과 한 채팅방 초대가 가능하며, 가맹점은 자체 지점 내부로 격리됩니다
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {academyBranches.map((b) => (
            <div
              key={b.tenant_id}
              className="bg-white rounded-2xl border border-slate-200 p-4 flex items-center justify-between gap-3"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="font-extrabold text-sm text-slate-900 truncate">
                    {b.name}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-md text-[10px] font-extrabold ${
                      b.tenant_type === "DIRECT"
                        ? "bg-emerald-100 text-emerald-700"
                        : "bg-amber-100 text-amber-800"
                    }`}
                  >
                    {b.tenant_type === "DIRECT" ? "직영 지점" : "가맹 학원"}
                  </span>
                  <span className="text-[11px] font-bold text-slate-400">
                    교직원 {b.member_count}명
                  </span>
                </div>
                <p className="text-xs text-slate-500">
                  {b.is_primary_group
                    ? "💬 본사 · 직영 본원/분원 통합 채팅방 초대 허용"
                    : "🔒 지점 단독 메신저 격리 (본사·타지점 비노출)"}
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleToggleChatGroup(b)}
                  className="px-3 py-1.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-[11px] font-bold text-slate-700"
                >
                  {b.is_primary_group ? "채팅 분리" : "통합 편입"}
                </button>
                {!PROTECTED_TENANT_IDS.has(b.tenant_id.toLowerCase()) &&
                  b.member_count === 0 && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDeleteTenant(b)}
                      className="px-2.5 py-1.5 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-[11px] font-bold text-rose-600 disabled:opacity-50"
                    >
                      삭제
                    </button>
                  )}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 모달 1: 외부 기업 그룹웨어 분양 개설 */}
      {provisionOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-xl overflow-hidden my-8">
            <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between">
              <div>
                <h3 className="text-base font-extrabold">
                  🌐 외부 기업 본부 홈(/hq) 분양 개설
                </h3>
                <p className="text-[11px] text-slate-300 mt-0.5">
                  독립된 회사명·로고·조직도·결재·채팅 공간을 1분 만에 개설합니다
                </p>
              </div>
              <button
                type="button"
                onClick={() => setProvisionOpen(false)}
                className="text-slate-400 hover:text-white text-xl"
              >
                &times;
              </button>
            </div>

            <form
              onSubmit={handleProvisionSubmit}
              className="p-6 space-y-4 text-xs max-h-[80vh] overflow-y-auto"
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">
                    분양 기업(회사)명 <span className="text-rose-500">*</span>
                  </label>
                  <input
                    required
                    value={companyName}
                    onChange={(e) => setCompanyName(e.target.value)}
                    placeholder="예: (주)에듀테크코리아"
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 font-bold text-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 mb-1">
                    회사 고유 코드 (미입력 시 자동생성)
                  </label>
                  <input
                    value={companyCode}
                    onChange={(e) => setCompanyCode(e.target.value)}
                    placeholder="예: EDUTECH-2026"
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 font-mono font-bold text-slate-900"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">
                    사이드바 워크스페이스 부제
                  </label>
                  <input
                    value={workspaceSubtitle}
                    onChange={(e) => setWorkspaceSubtitle(e.target.value)}
                    className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 font-semibold text-slate-800"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 mb-1">
                    회사 로고 이미지 (선택)
                  </label>
                  <div className="flex items-center gap-2">
                    {logoPath && (
                      <img
                        src={resolveStoragePublicUrl(logoPath) || ""}
                        alt="logo"
                        className="w-9 h-9 rounded-xl object-cover border border-slate-200"
                      />
                    )}
                    <label className="px-3 py-2 rounded-xl border border-slate-300 bg-slate-50 hover:bg-slate-100 font-bold cursor-pointer">
                      {uploadingLogo ? "업로드 중..." : "로고 선택"}
                      <input
                        type="file"
                        accept="image/*"
                        onChange={handleUploadLogo}
                        className="hidden"
                      />
                    </label>
                  </div>
                </div>
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1.5">
                  업종별 초기 메뉴 구성 프리셋
                </label>
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setPreset("GENERAL")}
                    className={`p-3 rounded-xl border text-left transition-all ${
                      preset === "GENERAL"
                        ? "border-brand bg-blue-50/70 text-slate-900"
                        : "border-slate-200 text-slate-600"
                    }`}
                  >
                    <div className="font-extrabold">🏢 일반 기업형 (권장)</div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      인사·근태·휴가·결재·경비·급여·공지·회의록·메신저 제공 (출판메뉴 숨김)
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreset("PUBLISHING")}
                    className={`p-3 rounded-xl border text-left transition-all ${
                      preset === "PUBLISHING"
                        ? "border-brand bg-blue-50/70 text-slate-900"
                        : "border-slate-200 text-slate-600"
                    }`}
                  >
                    <div className="font-extrabold">📚 출판 · 교육 기업형</div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      일반 그룹웨어 전체 + 출판 공정·ISBN·문항 스튜디오 포함
                    </div>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <input
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="대표전화 (선택)"
                  className="px-3 py-2 rounded-xl border border-slate-200"
                />
                <input
                  value={bizNo}
                  onChange={(e) => setBizNo(e.target.value)}
                  placeholder="사업자번호 (선택)"
                  className="px-3 py-2 rounded-xl border border-slate-200"
                />
                <input
                  value={customDomain}
                  onChange={(e) => setCustomDomain(e.target.value)}
                  placeholder="전용도메인 (선택)"
                  className="px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>

              <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-3">
                <div>
                  <div className="font-extrabold text-slate-900">
                    👑 최초 대표자(CEO, Lv.5) 계정 즉시 발급 (선택)
                  </div>
                  <p className="text-[11px] text-slate-500">
                    함께 입력하면 해당 회사의 최고관리자(대표이사) 로그인 계정이 즉시 생성됩니다.
                  </p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    value={ceoName}
                    onChange={(e) => setCeoName(e.target.value)}
                    placeholder="대표자 성명 (예: 김대표)"
                    className="px-3 py-2 rounded-xl border border-slate-300 bg-white font-bold"
                  />
                  <input
                    value={ceoPhone}
                    onChange={(e) => setCeoPhone(formatPhone(e.target.value))}
                    placeholder="휴대폰 로그인 ID (010-XXXX-XXXX)"
                    className="px-3 py-2 rounded-xl border border-slate-300 bg-white font-bold"
                  />
                  <input
                    type="password"
                    value={ceoPassword}
                    onChange={(e) => setCeoPassword(e.target.value)}
                    placeholder="초기 비밀번호 (6자리 이상)"
                    className="px-3 py-2 rounded-xl border border-slate-300 bg-white font-bold"
                  />
                  <input
                    type="email"
                    value={ceoEmail}
                    onChange={(e) => setCeoEmail(e.target.value)}
                    placeholder="표시 이메일 (선택)"
                    className="px-3 py-2 rounded-xl border border-slate-300 bg-white"
                  />
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setProvisionOpen(false)}
                  className="px-4 py-2.5 rounded-xl border border-slate-200 font-bold text-slate-600"
                >
                  취소
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="px-5 py-2.5 rounded-xl bg-brand hover:bg-brand-hover text-white font-extrabold disabled:opacity-50"
                >
                  {busy ? "개설 처리 중..." : "기업 워크스페이스 개설하기"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 모달 2: 직영 분원 / 가맹점 추가 */}
      {branchModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-md overflow-hidden">
            <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between">
              <h3 className="text-base font-extrabold">
                🏫 신규 학원 지점 개설
              </h3>
              <button
                type="button"
                onClick={() => setBranchModalOpen(false)}
                className="text-slate-400 hover:text-white text-xl"
              >
                &times;
              </button>
            </div>

            <form onSubmit={handleCreateBranch} className="p-6 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setBranchType("DIRECT")}
                  className={`p-3 rounded-xl border text-left ${
                    branchType === "DIRECT"
                      ? "border-emerald-500 bg-emerald-50/70"
                      : "border-slate-200"
                  }`}
                >
                  <div className="font-extrabold text-slate-900">
                    🟢 직영 분원 (DIRECT)
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    본사·본원과 사내 메신저 조직도 및 한 채팅방 공유
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setBranchType("FRANCHISE")}
                  className={`p-3 rounded-xl border text-left ${
                    branchType === "FRANCHISE"
                      ? "border-amber-500 bg-amber-50/70"
                      : "border-slate-200"
                  }`}
                >
                  <div className="font-extrabold text-slate-900">
                    🟡 외부 가맹점
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    지점 내부 단독 채팅으로 본사·타지점과 분리
                  </div>
                </button>
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1">
                  지점명 <span className="text-rose-500">*</span>
                </label>
                <input
                  required
                  value={branchName}
                  onChange={(e) => setBranchName(e.target.value)}
                  placeholder="예: 분당 직영관"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 font-bold"
                />
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <input
                  value={branchCeo}
                  onChange={(e) => setBranchCeo(e.target.value)}
                  placeholder="원장명 (선택)"
                  className="px-3 py-2 rounded-xl border border-slate-200"
                />
                <input
                  value={branchPhone}
                  onChange={(e) => setBranchPhone(e.target.value)}
                  placeholder="대표 연락처 (선택)"
                  className="px-3 py-2 rounded-xl border border-slate-200"
                />
              </div>

              <input
                value={branchAddress}
                onChange={(e) => setBranchAddress(e.target.value)}
                placeholder="지점 주소 (선택)"
                className="w-full px-3 py-2 rounded-xl border border-slate-200"
              />

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setBranchModalOpen(false)}
                  className="px-4 py-2 rounded-xl border border-slate-200 font-bold text-slate-600"
                >
                  취소
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold disabled:opacity-50"
                >
                  {busy ? "등록 중..." : "지점 개설하기"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 모달 3: 외부 분양 기업 대표자(CEO) 계정 발급 / 비밀번호 재설정 */}
      {ceoModalTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-md overflow-hidden">
            <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between">
              <div>
                <h3 className="text-base font-extrabold">
                  👑 [{ceoModalTarget.name}] 대표자 계정 발급 · 재설정
                </h3>
                <p className="text-[11px] text-slate-300 mt-0.5">
                  입력한 휴대폰 번호로 즉시 로그인 가능한 최고관리자(CEO) 계정을 활성화합니다
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCeoModalTarget(null)}
                className="text-slate-400 hover:text-white text-xl"
              >
                &times;
              </button>
            </div>

            <form
              onSubmit={handleUpsertExternalCeo}
              className="p-6 space-y-3.5 text-xs"
            >
              <div>
                <label className="block font-bold text-slate-700 mb-1">
                  대표자 성명 <span className="text-rose-500">*</span>
                </label>
                <input
                  required
                  value={targetCeoName}
                  onChange={(e) => setTargetCeoName(e.target.value)}
                  placeholder="예: 홍길동"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 font-bold text-slate-900"
                />
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1">
                  로그인 휴대폰 번호 <span className="text-rose-500">*</span>
                </label>
                <input
                  required
                  value={targetCeoPhone}
                  onChange={(e) => setTargetCeoPhone(formatPhone(e.target.value))}
                  placeholder="010-0071-0071"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 font-bold text-slate-900"
                />
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1">
                  초기/변경 비밀번호 (6자리 이상){" "}
                  <span className="text-rose-500">*</span>
                </label>
                <input
                  required
                  type="password"
                  minLength={6}
                  value={targetCeoPw}
                  onChange={(e) => setTargetCeoPw(e.target.value)}
                  placeholder="비밀번호 6자리 이상"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 font-bold text-slate-900"
                />
              </div>

              <div>
                <label className="block font-bold text-slate-700 mb-1">
                  표시 이메일 (선택)
                </label>
                <input
                  type="email"
                  value={targetCeoEmail}
                  onChange={(e) => setTargetCeoEmail(e.target.value)}
                  placeholder="ceo@company.com (미입력 시 휴대폰 번호로 로그인)"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-slate-800"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCeoModalTarget(null)}
                  className="px-4 py-2 rounded-xl border border-slate-200 font-bold text-slate-600"
                >
                  취소
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="px-5 py-2 rounded-xl bg-brand hover:bg-brand-hover text-white font-extrabold disabled:opacity-50"
                >
                  {busy ? "처리 중..." : "계정 즉시 활성화"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
