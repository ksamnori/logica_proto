// src/components/hq/mobile/HqMobileMessengerTab.tsx
"use client";

import React, { useEffect, useRef } from "react";
import { useHqShell } from "@/components/hq/HqShellContext";
import InternalMessengerWorkspaceView from "@/components/messenger/InternalMessengerWorkspaceView";
import { useInternalMessengerEngine } from "@/lib/messenger/useInternalMessengerEngine";

interface Props {
  onChatRoomOpenChange?: (isOpen: boolean) => void;
  onActiveRoomIdChange?: (roomId: string | null) => void;
  initialOpenRoom?: { roomId: string; roomName?: string; seq: number } | null;
  subTab?: "new" | "list";
  onSubTabChange?: (next: "new" | "list") => void;
}

export default function HqMobileMessengerTab({
  onChatRoomOpenChange,
  onActiveRoomIdChange,
  initialOpenRoom,
  subTab,
  onSubTabChange,
}: Props) {
  const {
    instId,
    me,
    members: hqMembers,
    ghostMembers,
    companySettings,
    isHqAdmin,
    isDevSuperAdmin,
    refreshChatUnread,
  } = useHqShell();

  const mergedHqMembers = React.useMemo(
    () => (isDevSuperAdmin ? [...hqMembers, ...ghostMembers] : hqMembers),
    [ghostMembers, hqMembers, isDevSuperAdmin]
  );

  const instName = me?.name || "본부 구성원";
  const lastHandledSeqRef = useRef<number>(-1);

  const engine = useInternalMessengerEngine({
    instId,
    instName,
    myMember: me,
    externalHqMembers: mergedHqMembers,
    externalOrgNodes: companySettings?.extra_settings?.org_chart_nodes || null,
    externalCanPromoteTeamHub:
      isHqAdmin || isDevSuperAdmin || (me?.rank_level ?? 0) >= 4,
    isSurfaceOpen: true,
    enabled: Boolean(instId),
    defaultView: subTab || "list",
    enableAndroidNotificationDismiss: true,
    onUnreadCountChange: () => {
      void refreshChatUnread();
    },
  });

  useEffect(() => {
    if (
      subTab &&
      engine.activeView !== "room" &&
      engine.activeView !== subTab
    ) {
      engine.setActiveView(subTab);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subTab]);

  useEffect(() => {
    if (engine.activeView === "list" || engine.activeView === "new") {
      onSubTabChange?.(engine.activeView);
    }
  }, [engine.activeView, onSubTabChange]);

  useEffect(() => {
    onActiveRoomIdChange?.(
      engine.activeView === "room" ? engine.activeRoomId : null
    );
  }, [engine.activeView, engine.activeRoomId, onActiveRoomIdChange]);

  useEffect(() => {
    if (
      initialOpenRoom?.roomId &&
      initialOpenRoom.seq !== lastHandledSeqRef.current &&
      instId
    ) {
      lastHandledSeqRef.current = initialOpenRoom.seq;
      void engine.openRoom(
        initialOpenRoom.roomId,
        initialOpenRoom.roomName || "대화방"
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialOpenRoom, instId]);

  useEffect(() => {
    return () => {
      onChatRoomOpenChange?.(false);
      onActiveRoomIdChange?.(null);
    };
  }, [onChatRoomOpenChange, onActiveRoomIdChange]);

  return (
    <div className="flex-1 flex flex-col min-h-0 h-full overflow-hidden bg-white">
      <InternalMessengerWorkspaceView
        engine={engine}
        myInstId={instId}
        myName={instName}
        myMember={me}
        layout="mobile"
        onMobileRoomOpenChange={onChatRoomOpenChange}
      />
    </div>
  );
}
