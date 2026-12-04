// src/app/(dashboard)/messenger/page.tsx
"use client";

import React, { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import InternalMessengerWorkspaceView from "@/components/messenger/InternalMessengerWorkspaceView";
import ParentCounselingWorkspaceView from "@/components/messenger/ParentCounselingWorkspaceView";
import {
  checkStaffMessengerPermission,
  useInternalMessengerEngine,
} from "@/lib/messenger/useInternalMessengerEngine";
import { useParentCounselingEngine } from "@/lib/messenger/useParentCounselingEngine";
import { supabase } from "@/lib/supabase";

function AcademyMessengerWorkspace() {
  const searchParams = useSearchParams();
  const requestedRoomId =
    searchParams.get("room") || searchParams.get("roomId") || null;
  const requestedTab =
    searchParams.get("tab") === "parent" ? "parent" : "staff";

  const [activeTab, setActiveTab] = useState<"staff" | "parent">(requestedTab);
  const [instId, setInstId] = useState("");
  const [instName, setInstName] = useState("선생님");
  const [tenantId, setTenantId] = useState<string | null>(null);
  const [canUseInternal, setCanUseInternal] = useState<boolean | null>(null);
  const [canUseParent, setCanUseParent] = useState(false);

  useEffect(() => {
    const init = async () => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session?.user?.id) {
        setCanUseInternal(false);
        setCanUseParent(false);
        return;
      }

      const localId = (
        localStorage.getItem("logica_instructor_id") || session.user.id
      ).trim();
      const localName = (
        localStorage.getItem("logica_instructor_name") || "선생님"
      ).trim();
      const localRole = (
        localStorage.getItem("logica_instructor_role") || ""
      ).trim();
      const localPos = (
        localStorage.getItem("logica_instructor_position") || ""
      ).trim();
      const localTenant = (
        localStorage.getItem("logica_tenant_id") || ""
      ).trim();

      setInstId(localId);
      setInstName(localName);
      setTenantId(localTenant || null);

      const perm = await checkStaffMessengerPermission({
        instId: localId,
        role: localRole,
        position: localPos,
        tenantId: localTenant,
      });

      setCanUseInternal(perm.canUseInternalChat);
      setCanUseParent(perm.canUseParentChat);
      if (perm.effectiveTenantId) {
        setTenantId(perm.effectiveTenantId);
      }
      if (!perm.canUseParentChat && activeTab === "parent") {
        setActiveTab("staff");
      }
    };
    void init();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const internalEngine = useInternalMessengerEngine({
    instId,
    instName,
    myTenantId: tenantId,
    isSurfaceOpen: activeTab === "staff",
    enabled: Boolean(instId && canUseInternal),
    defaultView: "list",
    initialRoomId: requestedTab === "staff" ? requestedRoomId : null,
  });

  const parentEngine = useParentCounselingEngine({
    actor: "instructor",
    actorId: instId,
    actorName: instName,
    tenantId,
    isSurfaceOpen: activeTab === "parent",
    enabled: Boolean(instId && canUseParent),
  });

  useEffect(() => {
    if (
      requestedTab === "parent" &&
      requestedRoomId &&
      canUseParent &&
      parentEngine.rooms.length > 0 &&
      !parentEngine.activeRoomId
    ) {
      const matched = parentEngine.rooms.find(
        (r) => String(r.room_id) === String(requestedRoomId)
      );
      if (matched) {
        void parentEngine.openRoom(matched.room_id, matched.displayTitle);
      }
    }
  }, [requestedTab, requestedRoomId, canUseParent, parentEngine]);

  if (canUseInternal === null) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs font-bold text-slate-400">
        메신저 권한을 확인하는 중입니다...
      </div>
    );
  }

  if (!canUseInternal) {
    return (
      <div className="flex-1 flex items-center justify-center p-8 text-center">
        <div className="bg-white rounded-2xl border border-slate-200 p-8 max-w-md shadow-2xs">
          <div className="text-3xl mb-2">🔒</div>
          <h2 className="text-sm font-extrabold text-slate-800">
            메신저 접근 권한이 없습니다
          </h2>
          <p className="text-xs text-slate-500 mt-1">
            원장님 또는 관리자에게 [권한 관리]에서 메신저 사용 권한 허용을 요청해 주세요.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 h-full px-4 pb-4 overflow-hidden">
      <div className="flex-1 flex flex-col min-h-0 bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        {/* 상단 도메인 전환 탭 (사내 메신저 vs 학부모 상담) */}
        <div className="shrink-0 px-4 py-2.5 bg-slate-900 text-white flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveTab("staff")}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-extrabold transition-all flex items-center gap-1.5 ${
                activeTab === "staff"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-300 hover:bg-white/10"
              }`}
            >
              <span>💬 사내 메신저</span>
              {internalEngine.unreadCount > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold leading-none">
                  {internalEngine.unreadCount > 99
                    ? "99+"
                    : internalEngine.unreadCount}
                </span>
              )}
            </button>

            {canUseParent && (
              <button
                type="button"
                onClick={() => setActiveTab("parent")}
                className={`px-3.5 py-1.5 rounded-xl text-xs font-extrabold transition-all flex items-center gap-1.5 ${
                  activeTab === "parent"
                    ? "bg-white text-slate-900 shadow-xs"
                    : "text-slate-300 hover:bg-white/10"
                }`}
              >
                <span>👨‍👩‍👧 학부모 상담</span>
                {parentEngine.unreadCount > 0 && (
                  <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold leading-none">
                    {parentEngine.unreadCount > 99
                      ? "99+"
                      : parentEngine.unreadCount}
                  </span>
                )}
              </button>
            )}
          </div>

          <span className="text-[11px] text-slate-300 font-semibold hidden sm:inline">
            {activeTab === "staff"
              ? "본사 · 직영 분원 통합 협업 메신저"
              : "학부모 1:1 실시간 상담 센터"}
          </span>
        </div>

        {activeTab === "staff" ? (
          <InternalMessengerWorkspaceView
            engine={internalEngine}
            myInstId={instId}
            myName={instName}
            layout="desktop"
          />
        ) : (
          <ParentCounselingWorkspaceView
            engine={parentEngine}
            actor="instructor"
            layout="desktop"
          />
        )}
      </div>
    </div>
  );
}

export default function AcademyMessengerPage() {
  return (
    <Suspense
      fallback={
        <div className="flex-1 flex items-center justify-center text-xs font-bold text-slate-400">
          메신저를 불러오는 중입니다...
        </div>
      }
    >
      <AcademyMessengerWorkspace />
    </Suspense>
  );
}
