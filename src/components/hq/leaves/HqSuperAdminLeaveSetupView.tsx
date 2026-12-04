// src/components/hq/leaves/HqSuperAdminLeaveSetupView.tsx
"use client";

import React, { useEffect, useMemo, useState } from "react";
import { hqFetch } from "@/lib/hq/clientApi";
import {
  combineDaysAndHoursToLeaveDays,
  computeMemberAnnualLeaveLedgerForYear,
  formatLeaveDaysWithHours,
  roundLeave4,
  splitLeaveDaysToDaysAndHours,
} from "@/lib/hq/leaveBalanceEngine";
import type {
  HqAnnualLeavePolicyItem,
  HqApprovalDoc,
  HqLeaveAdjustmentItem,
  HqMember,
  HqUploadedMonthlyUsageItem,
} from "@/lib/hq/types";

interface RowDraft {
  daysStr: string;
  hoursStr: string;
  totalHoursStr: string;
  dirty: boolean;
}

interface Props {
  activeMembers: HqMember[];
  annualPolicy: HqAnnualLeavePolicyItem;
  leaveDocs: HqApprovalDoc[];
  adjustments: HqLeaveAdjustmentItem[];
  uploadedMonthly: HqUploadedMonthlyUsageItem[];
  isSuperAdmin: boolean;
  onBack?: () => void;
  onSaved: (nextAdjustments?: HqLeaveAdjustmentItem[]) => Promise<void>;
}

export default function HqSuperAdminLeaveSetupView({
  activeMembers,
  annualPolicy,
  leaveDocs,
  adjustments,
  uploadedMonthly,
  isSuperAdmin,
  onBack,
  onSaved,
}: Props) {
  const now = useMemo(() => new Date(), []);
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1;

  const [targetYear, setTargetYear] = useState<number>(currentYear);
  const [inputMode, setInputMode] = useState<"DAYS_HOURS" | "TOTAL_HOURS">(
    "DAYS_HOURS"
  );
  const [deptFilter, setDeptFilter] = useState("ALL");
  const [keyword, setKeyword] = useState("");
  const [reason, setReason] = useState(
    "이전 Flex 잔여 연차 이관 수동 설정"
  );
  const [confirmOnSave, setConfirmOnSave] = useState(true);
  const [drafts, setDrafts] = useState<Record<string, RowDraft>>({});
  const [saving, setSaving] = useState(false);

  const unconfirmedMemberIds = useMemo(
    () =>
      activeMembers
        .filter((m) => m.annual_leave_confirmed === false)
        .map((m) => m.instructor_id),
    [activeMembers]
  );

  const handleSetConfirmationForIds = async (
    ids: string[],
    confirmed: boolean,
    promptMsg?: string
  ) => {
    if (ids.length === 0) return;
    if (promptMsg && !confirm(promptMsg)) return;
    setSaving(true);
    try {
      await hqFetch("/api/hq/leaves", {
        method: "POST",
        body: {
          action: "SET_ANNUAL_LEAVE_CONFIRMATION",
          member_ids: ids,
          confirmed,
        },
      });
      await onSaved();
    } catch (err: unknown) {
      alert(
        err instanceof Error
          ? err.message
          : "연차 확정 상태 변경에 실패했습니다."
      );
    } finally {
      setSaving(false);
    }
  };

  const departments = useMemo(() => {
    const set = new Set<string>();
    activeMembers.forEach((m) => {
      if (m.department) set.add(m.department);
    });
    return Array.from(set);
  }, [activeMembers]);

  // 각 구성원별: (1) SUPER_ADMIN_OVERRIDE 제외 순수 잔여치, (2) 현재 실제 잔여치, (3) 기존 수동설정 여부 계산
  const memberComputedMap = useMemo(() => {
    const map = new Map<
      string,
      {
        autoGrantToDate: number;
        usedYear: number;
        nonOverrideNetRemain: number;
        currentRemainDays: number;
        existingOverride: HqLeaveAdjustmentItem | null;
      }
    >();

    const nonOverrideAdjs = adjustments.filter(
      (a) =>
        !(
          a.adjustment_category === "SUPER_ADMIN_OVERRIDE" &&
          a.year_month.startsWith(`${targetYear}-`)
        )
    );

    activeMembers.forEach((m) => {
      const commonParams = {
        memberId: m.instructor_id,
        hireDate: m.hire_date,
        groupHireDate: m.profile_extra?.group_hire_date || null,
        useMemberGroupHireDate: m.profile_extra?.use_group_hire_date !== false,
        weeklyWorkHours: Number(m.profile_extra?.weekly_work_hours ?? 40),
        resignDate: m.resign_date || null,
        year: targetYear,
        currentYear,
        currentMonth,
        policy: annualPolicy,
        leaveDocs,
        uploadedMonthly,
      };

      const baseLedger = computeMemberAnnualLeaveLedgerForYear({
        ...commonParams,
        adjustments: nonOverrideAdjs,
      });
      const fullLedger = computeMemberAnnualLeaveLedgerForYear({
        ...commonParams,
        adjustments,
      });

      const nonOverrideNet = roundLeave4(
        baseLedger.totalAutoGrantToDate +
          baseLedger.totalAdjustedYear -
          baseLedger.totalUsedYear
      );

      const existingOverride =
        adjustments.find(
          (a) =>
            String(a.member_id) === String(m.instructor_id) &&
            a.adjustment_category === "SUPER_ADMIN_OVERRIDE" &&
            a.year_month.startsWith(`${targetYear}-`)
        ) || null;

      map.set(m.instructor_id, {
        autoGrantToDate: baseLedger.totalAutoGrantToDate,
        usedYear: baseLedger.totalUsedYear,
        nonOverrideNetRemain: nonOverrideNet,
        currentRemainDays: fullLedger.availableRemainDays,
        existingOverride,
      });
    });

    return map;
  }, [
    activeMembers,
    adjustments,
    targetYear,
    currentYear,
    currentMonth,
    annualPolicy,
    leaveDocs,
    uploadedMonthly,
  ]);

  // 초기 입력칸 동기화 (현재 잔여 연차를 일+시간 / 총 시간으로 분해하여 표시)
  useEffect(() => {
    const next: Record<string, RowDraft> = {};
    activeMembers.forEach((m) => {
      const comp = memberComputedMap.get(m.instructor_id);
      const curRem = comp?.currentRemainDays ?? 0;
      const { days, hours, totalHours } = splitLeaveDaysToDaysAndHours(
        curRem,
        8
      );
      next[m.instructor_id] = {
        daysStr: String(days),
        hoursStr: String(hours),
        totalHoursStr: String(totalHours),
        dirty: false,
      };
    });
    setDrafts(next);
  }, [activeMembers, memberComputedMap]);

  const filteredMembers = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    return activeMembers.filter((m) => {
      if (deptFilter !== "ALL" && m.department !== deptFilter) return false;
      if (q) {
        const hay = `${m.name} ${m.department || ""} ${
          m.employee_no || ""
        }`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [activeMembers, deptFilter, keyword]);

  const updateMemberDaysHours = (
    memberId: string,
    daysStr: string,
    hoursStr: string
  ) => {
    const d = Math.max(0, Math.floor(Number(daysStr) || 0));
    const h = Math.max(0, Number(hoursStr) || 0);
    const totalHours = Math.round((d * 8 + h) * 100) / 100;
    const targetDays = combineDaysAndHoursToLeaveDays(d, h, 8);
    const curDays = memberComputedMap.get(memberId)?.currentRemainDays ?? 0;

    setDrafts((prev) => ({
      ...prev,
      [memberId]: {
        daysStr,
        hoursStr,
        totalHoursStr: String(totalHours),
        dirty: Math.abs(targetDays - curDays) >= 0.0001,
      },
    }));
  };

  const updateMemberTotalHours = (memberId: string, totalHoursStr: string) => {
    const th = Math.max(0, Number(totalHoursStr) || 0);
    const targetDays = roundLeave4(th / 8);
    const { days, hours } = splitLeaveDaysToDaysAndHours(targetDays, 8);
    const curDays = memberComputedMap.get(memberId)?.currentRemainDays ?? 0;

    setDrafts((prev) => ({
      ...prev,
      [memberId]: {
        daysStr: String(days),
        hoursStr: String(hours),
        totalHoursStr,
        dirty: Math.abs(targetDays - curDays) >= 0.0001,
      },
    }));
  };

  const dirtyMemberIds = useMemo(
    () =>
      activeMembers
        .map((m) => m.instructor_id)
        .filter((id) => Boolean(drafts[id]?.dirty)),
    [activeMembers, drafts]
  );

  if (!isSuperAdmin) {
    return (
      <div className="flex-1 flex items-center justify-center p-8 bg-white">
        <div className="max-w-md rounded-2xl border border-slate-200 p-8 text-center space-y-2 shadow-xs">
          <div className="text-3xl">👑</div>
          <h2 className="text-base font-extrabold text-slate-900">
            최고 관리자 전용 페이지입니다
          </h2>
          <p className="text-xs text-slate-500 leading-relaxed">
            권한 그룹의 <b>&lsquo;최고 관리자&rsquo;</b> 권한을 보유한 구성원만 잔여 연차를 시간 단위로 직접 수동 설정할 수 있습니다.
          </p>
        </div>
      </div>
    );
  }

  const handleBulkSave = async () => {
    if (dirtyMemberIds.length === 0) {
      alert("변경된 구성원이 없습니다. 수정할 구성원의 일/시간을 입력해 주세요.");
      return;
    }

    setSaving(true);
    try {
      const ym = `${targetYear}-${String(
        targetYear === currentYear ? currentMonth : 12
      ).padStart(2, "0")}`;

      const entries = dirtyMemberIds.map((id) => {
        const mem = activeMembers.find((m) => m.instructor_id === id)!;
        const comp = memberComputedMap.get(id)!;
        const dr = drafts[id];
        const targetDays =
          inputMode === "TOTAL_HOURS"
            ? roundLeave4(Math.max(0, Number(dr.totalHoursStr) || 0) / 8)
            : combineDaysAndHoursToLeaveDays(
                Number(dr.daysStr) || 0,
                Number(dr.hoursStr) || 0,
                8
              );

        return {
          member_id: id,
          member_name: mem.name,
          department: mem.department,
          mode: "SET" as const,
          base_remain_without_override: comp.nonOverrideNetRemain,
          target_remain_days: targetDays,
        };
      });

      const res = await hqFetch<{
        success: boolean;
        data?: { adjustments?: HqLeaveAdjustmentItem[]; appliedCount?: number };
      }>("/api/hq/leaves", {
        method: "POST",
        body: {
          action: "SET_SUPER_ADMIN_LEAVE_BALANCES",
          year: targetYear,
          year_month: ym,
          reason: reason.trim() || "이전 Flex 잔여 연차 이관 수동 설정",
          confirm_annual_leave: confirmOnSave,
          entries,
        },
      });

      await onSaved(res.data?.adjustments);
      alert(
        `${dirtyMemberIds.length}명의 잔여 연차가 시간 단위까지 정확히 반영되었습니다.`
      );
    } catch (err: unknown) {
      alert(
        err instanceof Error
          ? err.message
          : "잔여 연차 수동 설정 저장 중 오류가 발생했습니다."
      );
    } finally {
      setSaving(false);
    }
  };

  const handleResetMemberOverride = async (mem: HqMember) => {
    if (
      !confirm(
        `'${mem.name}' 님의 수동 설정을 해제하고 입사일 기준 자동 계산 연차로 되돌리시겠습니까?`
      )
    ) {
      return;
    }
    setSaving(true);
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: { adjustments?: HqLeaveAdjustmentItem[] };
      }>("/api/hq/leaves", {
        method: "POST",
        body: {
          action: "SET_SUPER_ADMIN_LEAVE_BALANCES",
          year: targetYear,
          year_month: `${targetYear}-12`,
          reason: "수동 설정 해제 (자동 계산 복원)",
          entries: [
            {
              member_id: mem.instructor_id,
              member_name: mem.name,
              department: mem.department,
              mode: "RESET",
              base_remain_without_override: 0,
              target_remain_days: 0,
            },
          ],
        },
      });
      await onSaved(res.data?.adjustments);
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "초기화 실패");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="w-full min-h-full flex-1 shrink-0 flex flex-col bg-white">
      {/* 상단 헤더 */}
      <div className="px-5 sm:px-7 xl:px-9 pt-7 pb-5 border-b border-slate-200 bg-white space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                className="w-8 h-8 mt-0.5 rounded-xl hover:bg-slate-100 text-slate-600 flex items-center justify-center text-lg font-bold shrink-0"
                title="휴가 관리로 돌아가기"
              >
                ‹
              </button>
            )}
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[22px] font-extrabold text-slate-900 tracking-tight">
                  잔여 연차 수동 설정 (시간 단위)
                </h1>
                <span className="px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 text-[11px] font-extrabold">
                  👑 최고 관리자 전용
                </span>
              </div>
              <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                이전 Flex에서 사용 후 남은 <b>현재 잔여 연차(일 · 시간 단위, 1일 = 8시간 기준)</b>를 그대로 입력하면 입사일 자동 발생분과의 차이를 정밀 보정하여 즉시 세팅합니다. 이후 새로 신청하는 연차·반차·시간차는 설정된 잔여분에서 자동 차감됩니다.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <label className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-50/70 border border-emerald-200 text-xs font-bold text-emerald-900 cursor-pointer">
              <input
                type="checkbox"
                checked={confirmOnSave}
                onChange={(e) => setConfirmOnSave(e.target.checked)}
                className="w-3.5 h-3.5 accent-[#16a34a]"
              />
              <span>저장 시 연차 확정(신청 허용) 함께 처리</span>
            </label>
            {unconfirmedMemberIds.length > 0 && (
              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  void handleSetConfirmationForIds(
                    unconfirmedMemberIds,
                    true,
                    `미확정 구성원 ${unconfirmedMemberIds.length}명을 현재 잔여 연차 기준으로 일괄 확정(신청 잠금 해제)하시겠습니까?`
                  )
                }
                className="px-3.5 py-2.5 rounded-xl border border-emerald-300 bg-white hover:bg-emerald-50 text-xs font-extrabold text-[#00a84b] disabled:opacity-40"
              >
                ✓ 미확정 {unconfirmedMemberIds.length}명 일괄 확정
              </button>
            )}
            {dirtyMemberIds.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  const resetMap: Record<string, RowDraft> = {};
                  activeMembers.forEach((m) => {
                    const curRem =
                      memberComputedMap.get(m.instructor_id)
                        ?.currentRemainDays ?? 0;
                    const { days, hours, totalHours } =
                      splitLeaveDaysToDaysAndHours(curRem, 8);
                    resetMap[m.instructor_id] = {
                      daysStr: String(days),
                      hoursStr: String(hours),
                      totalHoursStr: String(totalHours),
                      dirty: false,
                    };
                  });
                  setDrafts(resetMap);
                }}
                className="px-3.5 py-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-bold text-slate-600"
              >
                입력 되돌리기
              </button>
            )}
            <button
              type="button"
              disabled={saving || dirtyMemberIds.length === 0}
              onClick={() => void handleBulkSave()}
              className="px-5 py-2.5 rounded-xl bg-[#16a34a] hover:bg-[#15803d] text-white text-xs font-extrabold shadow-xs disabled:opacity-40 transition-colors"
            >
              {saving
                ? "저장 중..."
                : dirtyMemberIds.length > 0
                  ? `변경된 ${dirtyMemberIds.length}명 일괄 저장`
                  : "수정할 인원의 잔여 연차 입력"}
            </button>
          </div>
        </div>

        {/* 필터 · 입력 단위 모드 · 사유 바 */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              value={targetYear}
              onChange={(e) => setTargetYear(Number(e.target.value))}
              className="px-3 py-2 rounded-xl border border-slate-200 bg-white font-extrabold text-slate-800"
            >
              {[currentYear - 1, currentYear, currentYear + 1].map((yr) => (
                <option key={yr} value={yr}>
                  {yr}년 잔여 연차
                </option>
              ))}
            </select>

            <select
              value={deptFilter}
              onChange={(e) => setDeptFilter(e.target.value)}
              className="px-3 py-2 rounded-xl border border-slate-200 bg-white font-bold text-slate-700"
            >
              <option value="ALL">전체 부서 ({activeMembers.length}명)</option>
              {departments.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>

            <input
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder="구성원 이름 · 부서 검색..."
              className="px-3.5 py-2 rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:border-brand outline-none font-semibold text-slate-800 w-52"
            />

            <div className="inline-flex rounded-xl bg-slate-100 p-1 border border-slate-200/70">
              <button
                type="button"
                onClick={() => setInputMode("DAYS_HOURS")}
                className={`px-3 py-1 rounded-lg font-extrabold text-[11.5px] transition-colors ${
                  inputMode === "DAYS_HOURS"
                    ? "bg-white text-slate-900 shadow-2xs"
                    : "text-slate-500 hover:text-slate-800"
                }`}
              >
                일 + 시간 입력 (예: 2일 4시간)
              </button>
              <button
                type="button"
                onClick={() => setInputMode("TOTAL_HOURS")}
                className={`px-3 py-1 rounded-lg font-extrabold text-[11.5px] transition-colors ${
                  inputMode === "TOTAL_HOURS"
                    ? "bg-white text-slate-900 shadow-2xs"
                    : "text-slate-500 hover:text-slate-800"
                }`}
              >
                총 시간 입력 (예: 20시간)
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <span className="text-slate-500 font-bold shrink-0">기록 사유:</span>
            <input
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="이전 Flex 잔여 연차 이관 수동 설정"
              className="px-3 py-2 rounded-xl border border-slate-200 bg-white font-semibold text-slate-800 w-64 outline-none focus:border-brand"
            />
          </div>
        </div>
      </div>

      {/* 일괄 입력 테이블 */}
      <div className="flex-1 overflow-x-auto">
        <table className="w-full min-w-[920px] text-left border-collapse text-xs">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500 font-bold">
              <th className="py-3 pl-5 sm:pl-7 xl:pl-9 pr-4">구성원</th>
              <th className="py-3 px-4">입사일</th>
              <th className="py-3 px-4 text-right">입사일 기준 자동발생</th>
              <th className="py-3 px-4 text-right">금년 사용분</th>
              <th className="py-3 px-4 text-right">현재 잔여 연차</th>
              <th className="py-3 px-4">
                수동 설정할 잔여 연차 (1일 = 8시간)
              </th>
              <th className="py-3 px-4">환산 · 변동 미리보기</th>
              <th className="py-3 pl-4 pr-5 sm:pr-7 xl:pr-9 text-right">
                수동설정 · 연차 확정 상태
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {filteredMembers.map((m) => {
              const comp = memberComputedMap.get(m.instructor_id);
              const dr = drafts[m.instructor_id] || {
                daysStr: "0",
                hoursStr: "0",
                totalHoursStr: "0",
                dirty: false,
              };
              const targetDays =
                inputMode === "TOTAL_HOURS"
                  ? roundLeave4(Math.max(0, Number(dr.totalHoursStr) || 0) / 8)
                  : combineDaysAndHoursToLeaveDays(
                      Number(dr.daysStr) || 0,
                      Number(dr.hoursStr) || 0,
                      8
                    );
              const targetSplit = splitLeaveDaysToDaysAndHours(targetDays, 8);
              const curDays = comp?.currentRemainDays ?? 0;
              const diffDays = roundLeave4(targetDays - curDays);

              return (
                <tr
                  key={m.instructor_id}
                  className={`transition-colors ${
                    dr.dirty
                      ? "bg-emerald-50/45"
                      : "bg-white hover:bg-slate-50/60"
                  }`}
                >
                  <td className="py-3 pl-5 sm:pl-7 xl:pl-9 pr-4">
                    <div className="font-extrabold text-slate-900">
                      {m.name}
                    </div>
                    <div className="text-[11px] text-slate-400">
                      {m.department || "미지정"} · {m.job_title}
                    </div>
                  </td>

                  <td className="py-3 px-4 font-mono text-slate-600 tabular-nums">
                    {m.hire_date ? m.hire_date.slice(0, 10) : "-"}
                  </td>

                  <td className="py-3 px-4 text-right font-semibold text-slate-600 tabular-nums">
                    {formatLeaveDaysWithHours(comp?.autoGrantToDate ?? 0)}
                    <div className="text-[10.5px] text-slate-400">
                      ({Math.round((comp?.autoGrantToDate ?? 0) * 8 * 10) / 10}
                      시간)
                    </div>
                  </td>

                  <td className="py-3 px-4 text-right font-semibold text-slate-600 tabular-nums">
                    {formatLeaveDaysWithHours(comp?.usedYear ?? 0)}
                  </td>

                  <td className="py-3 px-4 text-right font-extrabold text-slate-900 tabular-nums">
                    {formatLeaveDaysWithHours(curDays)}
                    <div className="text-[10.5px] font-medium text-slate-400">
                      ({curDays}일 · {Math.round(curDays * 8 * 10) / 10}시간)
                    </div>
                  </td>

                  <td className="py-3 px-4">
                    {inputMode === "DAYS_HOURS" ? (
                      <div className="flex items-center gap-1.5">
                        <div className="inline-flex items-center rounded-xl border border-slate-300 bg-white focus-within:border-[#16a34a] overflow-hidden">
                          <input
                            type="number"
                            min={0}
                            step={1}
                            value={dr.daysStr}
                            onChange={(e) =>
                              updateMemberDaysHours(
                                m.instructor_id,
                                e.target.value,
                                dr.hoursStr
                              )
                            }
                            className="w-16 px-2.5 py-1.5 text-right font-extrabold text-slate-900 outline-none tabular-nums"
                          />
                          <span className="pr-2.5 pl-1 text-[11px] font-bold text-slate-500 bg-slate-50/70 py-1.5 border-l border-slate-100">
                            일
                          </span>
                        </div>

                        <div className="inline-flex items-center rounded-xl border border-slate-300 bg-white focus-within:border-[#16a34a] overflow-hidden">
                          <input
                            type="number"
                            min={0}
                            max={7.5}
                            step={0.5}
                            value={dr.hoursStr}
                            onChange={(e) =>
                              updateMemberDaysHours(
                                m.instructor_id,
                                dr.daysStr,
                                e.target.value
                              )
                            }
                            className="w-16 px-2.5 py-1.5 text-right font-extrabold text-slate-900 outline-none tabular-nums"
                          />
                          <span className="pr-2.5 pl-1 text-[11px] font-bold text-slate-500 bg-slate-50/70 py-1.5 border-l border-slate-100">
                            시간
                          </span>
                        </div>

                        <button
                          type="button"
                          onClick={() =>
                            updateMemberDaysHours(m.instructor_id, "0", "0")
                          }
                          title="잔여 0일 0시간으로 빠른 입력"
                          className="px-2 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 text-[10.5px] font-bold text-slate-500"
                        >
                          0일
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <div className="inline-flex items-center rounded-xl border border-slate-300 bg-white focus-within:border-[#16a34a] overflow-hidden">
                          <input
                            type="number"
                            min={0}
                            step={0.5}
                            value={dr.totalHoursStr}
                            onChange={(e) =>
                              updateMemberTotalHours(
                                m.instructor_id,
                                e.target.value
                              )
                            }
                            className="w-24 px-3 py-1.5 text-right font-extrabold text-slate-900 outline-none tabular-nums"
                          />
                          <span className="pr-3 pl-1.5 text-[11px] font-bold text-slate-500 bg-slate-50/70 py-1.5 border-l border-slate-100">
                            시간
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            updateMemberTotalHours(m.instructor_id, "0")
                          }
                          className="px-2 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-100 text-[10.5px] font-bold text-slate-500"
                        >
                          0시간
                        </button>
                      </div>
                    )}
                  </td>

                  <td className="py-3 px-4 tabular-nums">
                    <div className="font-extrabold text-slate-800">
                      {formatLeaveDaysWithHours(targetDays)}{" "}
                      <span className="text-[11px] font-semibold text-slate-400">
                        (총 {targetSplit.totalHours}시간 / {targetDays}일)
                      </span>
                    </div>
                    {dr.dirty && (
                      <div
                        className={`text-[11px] font-extrabold mt-0.5 ${
                          diffDays >= 0 ? "text-[#00a84b]" : "text-rose-600"
                        }`}
                      >
                        {diffDays >= 0
                          ? `+${formatLeaveDaysWithHours(diffDays)} 증가`
                          : `-${formatLeaveDaysWithHours(Math.abs(diffDays))} 차감`}
                      </div>
                    )}
                  </td>

                  <td className="py-3 pl-4 pr-5 sm:pr-7 xl:pr-9 text-right">
                    <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                      {comp?.existingOverride ? (
                        <>
                          <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10.5px] font-extrabold">
                            수동설정됨
                          </span>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => void handleResetMemberOverride(m)}
                            className="px-2 py-1 rounded-lg border border-slate-200 hover:border-rose-200 hover:bg-rose-50 text-[10.5px] font-bold text-rose-600"
                          >
                            해제
                          </button>
                        </>
                      ) : (
                        <span className="text-[11px] text-slate-400 font-medium">
                          자동 계산
                        </span>
                      )}

                      {m.annual_leave_confirmed !== false ? (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() =>
                            void handleSetConfirmationForIds(
                              [m.instructor_id],
                              false,
                              `'${m.name}' 님의 연차 신청을 잠금(미확정) 상태로 전환하시겠습니까?`
                            )
                          }
                          title="확정됨 · 클릭 시 신청 잠금 전환"
                          className="px-2 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 text-[10.5px] font-extrabold"
                        >
                          ✓ 확정됨
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() =>
                            void handleSetConfirmationForIds(
                              [m.instructor_id],
                              true
                            )
                          }
                          title="현재 잔여 연차로 확정하여 신청 잠금 해제"
                          className="px-2.5 py-1 rounded-lg bg-[#16a34a] hover:bg-[#15803d] text-white text-[10.5px] font-extrabold"
                        >
                          🔒 확정하기 ✓
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
