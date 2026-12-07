// src/components/hq/mobile/HqMobileMessengerTab.tsx
"use client";

import React, { useEffect, useRef } from "react";
import { useHqShell } from "@/components/hq/HqShellContext";
import InternalMessengerWorkspaceView from "@/components/messenger/InternalMessengerWorkspaceView";
import { useInternalMessengerEngine } from "@/lib/messenger/useInternalMessengerEngine";

interface Props {
  onChatRoomOpenChange?: (isOpen: boolean) => void;
  onSubOverlayOpenChange?: (isOpen: boolean) => void;
  onActiveRoomIdChange?: (roomId: string | null) => void;
  initialOpenRoom?: { roomId: string; roomName?: string; seq: number } | null;
  subTab?: "new" | "list";
  onSubTabChange?: (next: "new" | "list") => void;
}

export default function HqMobileMessengerTab({
  onChatRoomOpenChange,
  onSubOverlayOpenChange,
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
  const onSubTabChangeRef = useRef(onSubTabChange);
  const onChatRoomOpenChangeRef = useRef(onChatRoomOpenChange);
  const onSubOverlayOpenChangeRef = useRef(onSubOverlayOpenChange);
  const onActiveRoomIdChangeRef = useRef(onActiveRoomIdChange);

  useEffect(() => {
    onSubTabChangeRef.current = onSubTabChange;
  }, [onSubTabChange]);

  useEffect(() => {
    onChatRoomOpenChangeRef.current = onChatRoomOpenChange;
  }, [onChatRoomOpenChange]);

  useEffect(() => {
    onSubOverlayOpenChangeRef.current = onSubOverlayOpenChange;
  }, [onSubOverlayOpenChange]);

  useEffect(() => {
    onActiveRoomIdChangeRef.current = onActiveRoomIdChange;
  }, [onActiveRoomIdChange]);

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

  // 부모(subTab) ↔ 메신저 엔진(engine.activeView) 양방향 핑퐁 루프 방지:
  // 실제로 값이 바뀐 한쪽 방향만 단방향으로 동기화합니다.
  const prevSubTabRef = useRef<"new" | "list" | undefined>(subTab);
  const prevEngineViewRef = useRef(engine.activeView);

  useEffect(() => {
    if (subTab && subTab !== prevSubTabRef.current) {
      prevSubTabRef.current = subTab;
      if (engine.activeView !== "room" && engine.activeView !== subTab) {
        prevEngineViewRef.current = subTab;
        engine.setActiveView(subTab);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subTab]);

  useEffect(() => {
    if (engine.activeView !== prevEngineViewRef.current) {
      prevEngineViewRef.current = engine.activeView;
      if (
        (engine.activeView === "list" || engine.activeView === "new") &&
        engine.activeView !== prevSubTabRef.current
      ) {
        prevSubTabRef.current = engine.activeView;
        onSubTabChangeRef.current?.(engine.activeView);
      }
    }
  }, [engine.activeView]);

  useEffect(() => {
    onActiveRoomIdChangeRef.current?.(
      engine.activeView === "room" ? engine.activeRoomId : null
    );
  }, [engine.activeView, engine.activeRoomId]);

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

  // 실제 언마운트 시에만 상태 초기화 (부모 리렌더에 의한 오작동 차단)
  useEffect(() => {
    return () => {
      onChatRoomOpenChangeRef.current?.(false);
      onSubOverlayOpenChangeRef.current?.(false);
      onActiveRoomIdChangeRef.current?.(null);
    };
  }, []);

  return (
    <div className="flex-1 flex flex-col min-h-0 h-full overflow-hidden bg-white">
      <InternalMessengerWorkspaceView
        engine={engine}
        myInstId={instId}
        myName={instName}
        myMember={me}
        layout="mobile"
        onMobileRoomOpenChange={onChatRoomOpenChange}
        onMobileSubOverlayChange={onSubOverlayOpenChange}
      />
    </div>
  );
}
