// src/app/(hq)/hq/leave-setup/page.tsx
"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useHqShell } from "@/components/hq/HqShellContext";
import HqSuperAdminLeaveSetupView from "@/components/hq/leaves/HqSuperAdminLeaveSetupView";
import { hqFetch } from "@/lib/hq/clientApi";
import { DEFAULT_ANNUAL_LEAVE_SETTINGS } from "@/lib/hq/defaultLeaveSettings";
import { useHqHref } from "@/lib/hq/hqRoutes";
import type {
  HqApprovalDoc,
  HqLeaveAdjustmentItem,
  HqUploadedMonthlyUsageItem,
} from "@/lib/hq/types";

export default function HqLeaveManualSetupPage() {
  const router = useRouter();
  const hqHref = useHqHref();
  const { members, companySettings, isHqAdmin, refreshMembers } = useHqShell();

  const [loading, setLoading] = useState(true);
  const [leaveDocs, setLeaveDocs] = useState<HqApprovalDoc[]>([]);
  const [adjustments, setAdjustments] = useState<HqLeaveAdjustmentItem[]>([]);
  const [uploadedMonthly, setUploadedMonthly] = useState<
    HqUploadedMonthlyUsageItem[]
  >([]);

  const activeMembers = useMemo(
    () =>
      members
        .filter((m) => m.work_status === "재직" && !m.is_ghost)
        .sort((a, b) => a.name.localeCompare(b.name, "ko")),
    [members]
  );

  const annualPolicy = useMemo(() => {
    const settings =
      companySettings?.extra_settings?.annual_leave_settings ||
      DEFAULT_ANNUAL_LEAVE_SETTINGS;
    return settings.policies?.[0] || DEFAULT_ANNUAL_LEAVE_SETTINGS.policies[0];
  }, [companySettings]);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: {
          adjustments?: HqLeaveAdjustmentItem[];
          uploadedMonthly?: HqUploadedMonthlyUsageItem[];
          leaveDocs?: HqApprovalDoc[];
        };
      }>("/api/hq/leaves");
      setAdjustments(res?.data?.adjustments || []);
      setUploadedMonthly(res?.data?.uploadedMonthly || []);
      setLeaveDocs(res?.data?.leaveDocs || []);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  if (loading && activeMembers.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center p-12 text-xs font-bold text-slate-400">
        구성원 연차 원장을 불러오는 중입니다...
      </div>
    );
  }

  return (
    <HqSuperAdminLeaveSetupView
      activeMembers={activeMembers}
      annualPolicy={annualPolicy}
      leaveDocs={leaveDocs}
      adjustments={adjustments}
      uploadedMonthly={uploadedMonthly}
      isSuperAdmin={isHqAdmin}
      onBack={() => router.push(hqHref("/hq/leave-management"))}
      onSaved={async (nextAdjs) => {
        if (nextAdjs) setAdjustments(nextAdjs);
        await Promise.all([loadData(), refreshMembers()]);
      }}
    />
  );
}
