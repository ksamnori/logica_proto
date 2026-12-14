// src/components/hq/HqSidebar.tsx
"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useHqShell } from "./HqShellContext";
import { getRankMeta } from "@/lib/hq/constants";
import { resolveStoragePublicUrl } from "@/lib/hq/clientApi";
import { useHqHref } from "@/lib/hq/hqRoutes";
import { toCanonicalHqPath } from "@/lib/hq/hqRouteUtils";

export default function HqSidebar() {
  const pathname = usePathname();
  const canonicalPath = toCanonicalHqPath(pathname);
  const router = useRouter();
  const hqHref = useHqHref();
  const {
    me,
    isHqAdmin,
    isDevSuperAdmin,
    companySettings,
    isExternalHq,
    isWorkspaceSwitched,
    switchWorkspace,
    canAccessMenu,
    pendingApprovalCount,
    unsignedContractCount,
    unreadChatCount,
    pendingMembers,
    sessionExpired,
    sidebarCollapsed,
    toggleSidebar,
    openProfileModal,
    openSettingsModal,
    logout,
  } = useHqShell();

  const rankMeta = getRankMeta(me?.rank_code);
  const companyLogoUrl = resolveStoragePublicUrl(
    companySettings?.logo_image_url
  );

  const isActive = (href: string) => {
    if (href === "/hq") return canonicalPath === "/hq";
    return canonicalPath === href || canonicalPath.startsWith(`${href}/`);
  };

  const isTimeMgmtRoute =
    isActive("/hq/work-management") ||
    isActive("/hq/leave-management") ||
    isActive("/hq/leave-setup");
  const [timeMgmtOpen, setTimeMgmtOpen] = useState(isTimeMgmtRoute);

  useEffect(() => {
    if (isTimeMgmtRoute) {
      setTimeMgmtOpen(true);
    }
  }, [isTimeMgmtRoute]);

  const navItemClass = (href: string) =>
    `w-full flex items-center justify-between px-3.5 py-2 rounded-xl font-bold text-[13px] transition-all ${
      isActive(href)
        ? "bg-brand text-white shadow-md"
        : "text-slate-300 hover:bg-slate-800 hover:text-white"
    }`;

  const showWorkMgmt = canAccessMenu("/hq/work-management");
  const showLeaveMgmt = canAccessMenu("/hq/leave-management");
  const showTimeMgmtGroup = showWorkMgmt || showLeaveMgmt || isHqAdmin;

  const showHrSection =
    canAccessMenu("/hq/notices") ||
    canAccessMenu("/hq/members") ||
    canAccessMenu("/hq/org-chart") ||
    canAccessMenu("/hq/meetings") ||
    canAccessMenu("/hq/attendance") ||
    canAccessMenu("/hq/leaves") ||
    showTimeMgmtGroup ||
    canAccessMenu("/hq/approvals") ||
    canAccessMenu("/hq/contracts");

  const showFinanceSection =
    canAccessMenu("/hq/expenses") ||
    canAccessMenu("/hq/payroll") ||
    canAccessMenu("/hq/year-end-tax") ||
    canAccessMenu("/hq/insights");

  const showPubSection =
    canAccessMenu("/hq/publishing") ||
    canAccessMenu("/hq/editorial") ||
    canAccessMenu("/hq/analytics") ||
    canAccessMenu("/hq/contest-db");

  const showSystemSection =
    canAccessMenu("/hq/messenger") ||
    canAccessMenu("/hq/settings") ||
    isDevSuperAdmin;

  if (sidebarCollapsed) {
    const allCompactLinks = [
      { href: "/hq", icon: "🏠", label: "본부 홈 대시보드", always: true },
      { href: "/hq/notices", icon: "📢", label: "공지" },
      { href: "/hq/members", icon: "👥", label: "구성원" },
      { href: "/hq/org-chart", icon: "🏢", label: "조직도" },
      { href: "/hq/meetings", icon: "💬", label: "미팅 · 회의" },
      { href: "/hq/attendance", icon: "⏱️", label: "근무" },
      { href: "/hq/leaves", icon: "🏖️", label: "내 휴가" },
      { href: "/hq/work-management", icon: "🕒", label: "근무 관리" },
      { href: "/hq/leave-management", icon: "🗓️", label: "휴가 관리" },
      { href: "/hq/approvals", icon: "📋", label: "워크플로우" },
      { href: "/hq/contracts", icon: "📑", label: "전자계약 · 저작권" },
      { href: "/hq/expenses", icon: "💳", label: "비용 · 경비 정산" },
      { href: "/hq/payroll", icon: "💰", label: "급여 · 인세 · 원천세" },
      { href: "/hq/year-end-tax", icon: "🧾", label: "연말정산" },
      { href: "/hq/insights", icon: "📈", label: "인사이트" },
      { href: "/hq/publishing", icon: "📚", label: "출판 공정 · ISBN 보드" },
      { href: "/hq/editorial", icon: "🧭", label: "집필 · 문항 분류 스튜디오" },
      { href: "/hq/manuscript-review", icon: "📝", label: "집필 원고 검수" },
      { href: "/hq/board-preview", icon: "🖥️", label: "전자칠판 가로 재배치" },
      { href: "/hq/analytics", icon: "📊", label: "진단평가 분석" },
      { href: "/hq/contest-db", icon: "📐", label: "사고력·문장제 문제 DB" },
      { href: "/hq/messenger", icon: "💬", label: "사내 메신저" },
      ...(isDevSuperAdmin
        ? [
            { href: "/hq/tenants", icon: "🌐", label: "기업 · 지점 분양 관리 (Lv.6)", always: true },
            { href: "/hq/permissions", icon: "🔐", label: "포털 권한 관리 (Lv.6)", always: true },
            { href: "/hq/dev-tools", icon: "🛠️", label: "개발자 데이터 관리 (Lv.6)", always: true },
          ]
        : []),
    ];
    const compactLinks = allCompactLinks.filter(
      (item) => item.always || canAccessMenu(item.href)
    );

    return (
      <aside className="print:hidden w-[64px] bg-slate-900 text-slate-200 flex flex-col items-center border-r border-slate-800 shrink-0 z-20 select-none py-3 gap-2">
        <button
          type="button"
          onClick={toggleSidebar}
          title="사이드바 펼치기"
          className="w-10 h-10 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center justify-center text-sm font-extrabold transition-colors shrink-0"
        >
          ◫
        </button>
        <div className="w-8 h-px bg-slate-800 my-0.5" />
        <nav className="flex-1 overflow-y-auto w-full px-2 space-y-1 custom-scroll flex flex-col items-center">
          {compactLinks.map((item) => (
            <Link
              key={item.href}
              href={hqHref(item.href)}
              title={item.label}
              className={`relative w-10 h-10 rounded-xl flex items-center justify-center text-base transition-all shrink-0 ${
                isActive(item.href)
                  ? "bg-brand text-white shadow-md"
                  : "text-slate-300 hover:bg-slate-800 hover:text-white"
              }`}
            >
              <span>{item.icon}</span>
              {item.href === "/hq/messenger" && unreadChatCount > 0 && (
                <span className="absolute top-1 right-1 w-2.5 h-2.5 rounded-full bg-rose-500 ring-2 ring-slate-900" />
              )}
              {item.href === "/hq/members" && pendingMembers.length > 0 && (
                <span className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-white text-[9px] font-extrabold flex items-center justify-center ring-2 ring-slate-900">
                  {pendingMembers.length}
                </span>
              )}
            </Link>
          ))}
          {canAccessMenu("/hq/settings") && (
            <button
              type="button"
              onClick={() => openSettingsModal("company")}
              title="설정"
              className="w-10 h-10 rounded-xl flex items-center justify-center text-base text-slate-300 hover:bg-slate-800 hover:text-white transition-all shrink-0"
            >
              ⚙️
            </button>
          )}
        </nav>
      </aside>
    );
  }

  const brandTitle =
    companySettings?.company_name?.trim() || "(주)천종현수학연구소";
  const brandSubtitle =
    companySettings?.extra_settings?.workspace_subtitle?.trim() ||
    (isExternalHq
      ? "올인원 그룹웨어 · HR 워크스페이스"
      : "출판 · 연구 본부 올인원 HR");
  const brandInitial = brandTitle
    .replace(/^\(주\)|^주식회사|\s+/g, "")
    .slice(0, 2)
    .toUpperCase() || "HQ";

  return (
    <aside className="print:hidden w-[244px] bg-slate-900 text-slate-200 flex flex-col border-r border-slate-800 shrink-0 z-20 select-none">
      {isWorkspaceSwitched && (
        <div className="px-3 py-2 bg-indigo-600 text-white text-[11px] font-bold flex items-center justify-between gap-2 border-b border-indigo-500">
          <span className="truncate">🔄 전환 접속: {brandTitle}</span>
          <button
            type="button"
            onClick={() => void switchWorkspace(null)}
            className="px-2 py-0.5 rounded bg-white/20 hover:bg-white/30 text-[10px] font-extrabold shrink-0"
          >
            복귀
          </button>
        </div>
      )}

      {/* 상단 브랜드 로고 영역 */}
      <div
        onClick={() => router.push(hqHref("/hq"))}
        className="px-4 py-4 border-b border-slate-800 cursor-pointer hover:bg-slate-800/40 transition-colors"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="relative w-9 h-9 rounded-xl bg-slate-800 flex items-center justify-center text-white font-extrabold text-xs shadow-md shrink-0 overflow-hidden ring-1 ring-white/10">
              {companyLogoUrl ? (
                <img
                  src={companyLogoUrl}
                  alt="logo"
                  className="w-full h-full object-cover bg-white"
                />
              ) : isExternalHq ? (
                <span>{brandInitial}</span>
              ) : (
                <img
                  src="/favicon-teamflow-v2.svg?v=2026120702"
                  alt="팀플로우"
                  className="w-full h-full object-cover"
                />
              )}
            </div>
            <div className="min-w-0">
              <h1 className="text-[14px] font-bold text-white leading-tight truncate">
                {brandTitle}
              </h1>
              <p className="text-[11px] font-semibold text-slate-400 mt-0.5 truncate">
                {brandSubtitle}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              toggleSidebar();
            }}
            title="사이드바 접기"
            className="w-7 h-7 rounded-lg hover:bg-slate-700/80 text-slate-400 hover:text-white flex items-center justify-center text-sm shrink-0 transition-colors"
          >
            ◫
          </button>
        </div>

        {me && (
          <div className="mt-3 px-3 py-2 rounded-xl bg-slate-800/80 border border-slate-700/70 flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-xs font-bold text-white truncate">
                {me.name}{" "}
                <span className="text-slate-400 font-semibold">
                  {me.job_title}
                </span>
              </div>
              <div className="text-[11px] text-slate-400 truncate mt-0.5">
                {me.is_ghost
                  ? "👻 유령 구성원 · 목록 비노출"
                  : `${me.department} · 잔여연차 ${me.annual_leave_remain}일`}
              </div>
            </div>
            <span
              className={`px-2 py-0.5 rounded-md text-[10px] font-extrabold shrink-0 ${
                rankMeta.level >= 6
                  ? "bg-rose-600 text-white"
                  : "bg-slate-700 text-slate-200"
              }`}
            >
              Lv.{rankMeta.level}
            </span>
          </div>
        )}
      </div>

      {/* 네비게이션 메뉴 */}
      <nav className="flex-1 overflow-y-auto p-3.5 space-y-4 custom-scroll">
        {sessionExpired && (
          <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 px-3 py-2.5 text-[12px] text-amber-200 leading-relaxed">
            인증 세션이 만료되어 일부 기능을 불러오지 못했습니다.
            <button
              onClick={logout}
              className="block mt-1.5 font-bold text-amber-100 underline"
            >
              다시 로그인하기
            </button>
          </div>
        )}

        {/* 1. 워크스페이스 홈 (항상 표시) */}
        <div>
          <div className="px-3 mb-1 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
            워크스페이스
          </div>
          <div className="space-y-0.5">
            <Link href={hqHref("/hq")} className={navItemClass("/hq")}>
              <span className="flex items-center gap-2.5 truncate">
                <span>🏠</span>
                <span>본부 홈 대시보드</span>
              </span>
            </Link>
            <button
              type="button"
              onClick={openProfileModal}
              className="w-full flex items-center justify-between px-3.5 py-2 rounded-xl font-bold text-[13px] text-slate-300 hover:bg-slate-800 hover:text-white transition-all"
            >
              <span className="flex items-center gap-2.5 truncate">
                <span>👤</span>
                <span>내 프로필</span>
              </span>
            </button>
          </div>
        </div>

        {/* 2. 인사(HR) · 근태 · 워크플로우 */}
        {showHrSection && (
          <div>
            <div className="px-3 mb-1 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
              인사(HR) · 근태 · 워크플로우
            </div>
            <div className="space-y-0.5">
              {canAccessMenu("/hq/notices") && (
                <Link
                  href={hqHref("/hq/notices")}
                  className={navItemClass("/hq/notices")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>📢</span>
                    <span>공지</span>
                  </span>
                </Link>
              )}

              {canAccessMenu("/hq/members") && (
                <Link
                  href={hqHref("/hq/members")}
                  className={navItemClass("/hq/members")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>👥</span>
                    <span>구성원</span>
                  </span>
                  {pendingMembers.length > 0 && (
                    <span
                      title={`가입 승인 대기 ${pendingMembers.length}명`}
                      className="px-2 py-0.5 rounded-full bg-amber-500 text-white text-[10.5px] font-extrabold shrink-0"
                    >
                      가입대기 {pendingMembers.length}
                    </span>
                  )}
                </Link>
              )}

              {canAccessMenu("/hq/org-chart") && (
                <Link
                  href={hqHref("/hq/org-chart")}
                  className={navItemClass("/hq/org-chart")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>🏢</span>
                    <span>조직도</span>
                  </span>
                </Link>
              )}

              {canAccessMenu("/hq/meetings") && (
                <Link
                  href={hqHref("/hq/meetings")}
                  className={navItemClass("/hq/meetings")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>💬</span>
                    <span>미팅 · 회의</span>
                  </span>
                </Link>
              )}

              {canAccessMenu("/hq/attendance") && (
                <Link
                  href={hqHref("/hq/attendance")}
                  className={navItemClass("/hq/attendance")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>⏱️</span>
                    <span>근무</span>
                  </span>
                </Link>
              )}

              {canAccessMenu("/hq/leaves") && (
                <Link
                  href={hqHref("/hq/leaves")}
                  className={navItemClass("/hq/leaves")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>🏖️</span>
                    <span>휴가</span>
                  </span>
                </Link>
              )}

              {showTimeMgmtGroup && (
                <div>
                  <button
                    type="button"
                    onClick={() => setTimeMgmtOpen((v) => !v)}
                    className={`w-full flex items-center justify-between px-3.5 py-2 rounded-xl font-bold text-[13px] transition-all ${
                      isTimeMgmtRoute && !timeMgmtOpen
                        ? "bg-slate-800 text-white"
                        : "text-slate-300 hover:bg-slate-800 hover:text-white"
                    }`}
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      <span>🧳</span>
                      <span>근태 관리</span>
                    </span>
                    <span className="text-[10px] text-slate-400">
                      {timeMgmtOpen ? "▾" : "▸"}
                    </span>
                  </button>

                  {timeMgmtOpen && (
                    <div className="mt-0.5 ml-3 pl-2.5 border-l border-slate-800 space-y-0.5">
                      {showWorkMgmt && (
                        <Link
                          href={hqHref("/hq/work-management")}
                          className={navItemClass("/hq/work-management")}
                        >
                          <span className="flex items-center gap-2 truncate">
                            <span>🕒</span>
                            <span>근무 관리</span>
                          </span>
                        </Link>
                      )}
                      {showLeaveMgmt && (
                        <Link
                          href={hqHref("/hq/leave-management")}
                          className={navItemClass("/hq/leave-management")}
                        >
                          <span className="flex items-center gap-2 truncate">
                            <span>🏖️</span>
                            <span>휴가 관리</span>
                          </span>
                        </Link>
                      )}
                      {isHqAdmin && (
                        <Link
                          href={hqHref("/hq/leave-setup")}
                          className={navItemClass("/hq/leave-setup")}
                        >
                          <span className="flex items-center gap-2 truncate">
                            <span>👑</span>
                            <span>연차 수동 설정</span>
                          </span>
                        </Link>
                      )}
                    </div>
                  )}
                </div>
              )}

              {canAccessMenu("/hq/approvals") && (
                <Link
                  href={hqHref("/hq/approvals")}
                  className={navItemClass("/hq/approvals")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>📋</span>
                    <span>워크플로우</span>
                  </span>
                  {pendingApprovalCount > 0 && (
                    <span className="px-2 py-0.5 rounded-full bg-rose-500 text-white text-[11px] font-extrabold shrink-0">
                      {pendingApprovalCount}
                    </span>
                  )}
                </Link>
              )}

              {canAccessMenu("/hq/contracts") && (
                <Link
                  href={hqHref("/hq/contracts")}
                  className={navItemClass("/hq/contracts")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>📑</span>
                    <span>전자계약 · 저작권</span>
                  </span>
                  {unsignedContractCount > 0 && (
                    <span className="px-2 py-0.5 rounded-full bg-amber-500 text-slate-950 text-[11px] font-extrabold shrink-0">
                      {unsignedContractCount}
                    </span>
                  )}
                </Link>
              )}
            </div>
          </div>
        )}

        {/* 3. 경비 · 급여 · 경영 */}
        {showFinanceSection && (
          <div>
            <div className="px-3 mb-1 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
              경비 · 급여 · 경영
            </div>
            <div className="space-y-0.5">
              {canAccessMenu("/hq/expenses") && (
                <Link
                  href={hqHref("/hq/expenses")}
                  className={navItemClass("/hq/expenses")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>💳</span>
                    <span>비용 · 경비 정산</span>
                  </span>
                </Link>
              )}

              {canAccessMenu("/hq/payroll") && (
                <Link
                  href={hqHref("/hq/payroll")}
                  className={navItemClass("/hq/payroll")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>💰</span>
                    <span>급여 · 인세 · 원천세</span>
                  </span>
                </Link>
              )}

              {canAccessMenu("/hq/year-end-tax") && (
                <Link
                  href={hqHref("/hq/year-end-tax")}
                  className={navItemClass("/hq/year-end-tax")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>🧾</span>
                    <span>연말정산</span>
                  </span>
                </Link>
              )}

              {canAccessMenu("/hq/insights") && (
                <Link
                  href={hqHref("/hq/insights")}
                  className={navItemClass("/hq/insights")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>📈</span>
                    <span>인사이트</span>
                  </span>
                </Link>
              )}
            </div>
          </div>
        )}

        {/* 4. 출판 제작 · 연구 DB */}
        {showPubSection && (
          <div>
            <div className="px-3 mb-1 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
              출판 제작 · 연구 DB
            </div>
            <div className="space-y-0.5">
              {canAccessMenu("/hq/publishing") && (
                <Link
                  href={hqHref("/hq/publishing")}
                  className={navItemClass("/hq/publishing")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>📚</span>
                    <span>출판 공정 · ISBN 보드</span>
                  </span>
                </Link>
              )}

              {canAccessMenu("/hq/editorial") && (
                <Link
                  href={hqHref("/hq/editorial")}
                  className={navItemClass("/hq/editorial")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>🧭</span>
                    <span className="truncate">집필 · 문항 분류 스튜디오</span>
                  </span>
                </Link>
              )}

              {canAccessMenu("/hq/manuscript-review") && (
                <Link
                  href={hqHref("/hq/manuscript-review")}
                  className={navItemClass("/hq/manuscript-review")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>📝</span>
                    <span className="truncate">집필 원고 검수</span>
                  </span>
                </Link>
              )}

              {canAccessMenu("/hq/board-preview") && (
                <Link
                  href={hqHref("/hq/board-preview")}
                  className={navItemClass("/hq/board-preview")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>🖥️</span>
                    <span className="truncate">전자칠판 가로 재배치 (임시)</span>
                  </span>
                </Link>
              )}

              {canAccessMenu("/hq/analytics") && (
                <Link
                  href={hqHref("/hq/analytics")}
                  className={navItemClass("/hq/analytics")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>📊</span>
                    <span className="truncate">진단평가 분석</span>
                  </span>
                </Link>
              )}

              {canAccessMenu("/hq/contest-db") && (
                <Link
                  href={hqHref("/hq/contest-db")}
                  className={navItemClass("/hq/contest-db")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>📐</span>
                    <span className="truncate">사고력·문장제 문제 DB</span>
                  </span>
                </Link>
              )}
            </div>
          </div>
        )}

        {/* 5. 소통 · 시스템 */}
        {showSystemSection && (
          <div>
            <div className="px-3 mb-1 text-[10px] font-bold text-slate-500 uppercase tracking-wider">
              소통 · 시스템
            </div>
            <div className="space-y-0.5">
              {canAccessMenu("/hq/messenger") && (
                <Link
                  href={hqHref("/hq/messenger")}
                  className={navItemClass("/hq/messenger")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>💬</span>
                    <span>사내 메신저</span>
                  </span>
                  {unreadChatCount > 0 && (
                    <span className="px-2 py-0.5 rounded-full bg-rose-500 text-white text-[11px] font-extrabold shrink-0">
                      {unreadChatCount}
                    </span>
                  )}
                </Link>
              )}

              {isDevSuperAdmin && (
                <Link
                  href={hqHref("/hq/tenants")}
                  className={navItemClass("/hq/tenants")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>🌐</span>
                    <span>기업 · 지점 분양 관리</span>
                  </span>
                  <span className="px-1.5 py-0.5 rounded-md bg-rose-600 text-white text-[9px] font-extrabold shrink-0">
                    Lv.6
                  </span>
                </Link>
              )}

              {isDevSuperAdmin && (
                <Link
                  href={hqHref("/hq/permissions")}
                  className={navItemClass("/hq/permissions")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>🔐</span>
                    <span>포털 권한 관리</span>
                  </span>
                  <span className="px-1.5 py-0.5 rounded-md bg-rose-600 text-white text-[9px] font-extrabold shrink-0">
                    Lv.6
                  </span>
                </Link>
              )}

              {canAccessMenu("/hq/settings") && (
                <button
                  type="button"
                  onClick={() => openSettingsModal("company")}
                  className={navItemClass("/hq/settings")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>⚙️</span>
                    <span>설정</span>
                  </span>
                </button>
              )}

              {isDevSuperAdmin && (
                <Link
                  href={hqHref("/hq/dev-tools")}
                  className={navItemClass("/hq/dev-tools")}
                >
                  <span className="flex items-center gap-2.5 truncate">
                    <span>🛠️</span>
                    <span>개발자 데이터 관리</span>
                  </span>
                  <span className="px-1.5 py-0.5 rounded-md bg-rose-600 text-white text-[9px] font-extrabold shrink-0">
                    Lv.6
                  </span>
                </Link>
              )}
            </div>
          </div>
        )}
      </nav>

      {/* 하단 상태 표시 */}
      <div className="p-3.5 border-t border-slate-800 text-[11px] text-slate-500 flex items-center justify-between">
        <span>{isExternalHq ? "Enterprise Workspace" : "HQ Publishing Suite"}</span>
        <span className="text-emerald-400 font-bold">● 정상 연결</span>
      </div>
    </aside>
  );
}
