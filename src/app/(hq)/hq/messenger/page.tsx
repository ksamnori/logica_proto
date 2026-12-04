// src/app/(hq)/hq/messenger/page.tsx
"use client";

import React, { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { useHqShell } from "@/components/hq/HqShellContext";
import InternalMessengerWorkspaceView from "@/components/messenger/InternalMessengerWorkspaceView";
import { useInternalMessengerEngine } from "@/lib/messenger/useInternalMessengerEngine";

function HqMessengerInner() {
  const searchParams = useSearchParams();
  const requestedRoomId =
    searchParams.get("roomId") || searchParams.get("room") || null;

  const {
    instId,
    me,
    members: hqMembers,
    ghostMembers,
    companySettings,
    isHqAdmin,
    isDevSuperAdmin,
    canAccessMenu,
    refreshChatUnread,
  } = useHqShell();

  const mergedHqMembers = React.useMemo(
    () => (isDevSuperAdmin ? [...hqMembers, ...ghostMembers] : hqMembers),
    [ghostMembers, hqMembers, isDevSuperAdmin]
  );

  const instName = me?.name || "본부 구성원";
  const externalCanPromote =
    isHqAdmin || isDevSuperAdmin || (me?.rank_level ?? 0) >= 4;

  const engine = useInternalMessengerEngine({
    instId,
    instName,
    myMember: me,
    externalHqMembers: mergedHqMembers,
    externalOrgNodes: companySettings?.extra_settings?.org_chart_nodes || null,
    externalCanPromoteTeamHub: externalCanPromote,
    isSurfaceOpen: true,
    enabled: Boolean(instId),
    defaultView: "new",
    initialRoomId: requestedRoomId,
    enableSessionRoomHandoff: true,
    onUnreadCountChange: () => {
      void refreshChatUnread();
    },
  });

  return (
    <div className="h-[calc(100vh-4rem)] w-full flex flex-col overflow-hidden bg-white">
      <InternalMessengerWorkspaceView
        engine={engine}
        myInstId={instId}
        myName={instName}
        myMember={me}
        layout="desktop"
        showHqLeftHub
        canAccessHqMenu={canAccessMenu}
      />
    </div>
  );
}

export default function HqMessengerPage() {
  return (
    <Suspense
      fallback={
        <div className="p-10 text-center text-xs font-bold text-slate-400">
          메신저를 불러오는 중입니다...
        </div>
      }
    >
      <HqMessengerInner />
    </Suspense>
  );
}
