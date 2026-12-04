// src/components/hq/HqChatDrawer.tsx
"use client";

import React from "react";
import { usePathname, useRouter } from "next/navigation";
import InternalMessengerWorkspaceView from "@/components/messenger/InternalMessengerWorkspaceView";
import { useHqHref } from "@/lib/hq/hqRoutes";
import { toCanonicalHqPath } from "@/lib/hq/hqRouteUtils";
import { useInternalMessengerEngine } from "@/lib/messenger/useInternalMessengerEngine";
import { useHqShell } from "./HqShellContext";

export default function HqChatDrawer() {
  const pathname = usePathname();
  const canonicalPath = toCanonicalHqPath(pathname);
  const router = useRouter();
  const hqHref = useHqHref();

  const {
    instId,
    me,
    members: hqMembers,
    ghostMembers,
    companySettings,
    unreadChatCount,
    chatDrawerOpen,
    closeChatDrawer,
    refreshChatUnread,
    isHqAdmin,
    isDevSuperAdmin,
  } = useHqShell();

  const mergedHqMembers = React.useMemo(
    () => (isDevSuperAdmin ? [...hqMembers, ...ghostMembers] : hqMembers),
    [ghostMembers, hqMembers, isDevSuperAdmin]
  );

  const instName = me?.name || "본부 구성원";
  const isMessengerPage =
    canonicalPath === "/hq/messenger" ||
    canonicalPath.startsWith("/hq/messenger/");

  const engine = useInternalMessengerEngine({
    instId,
    instName,
    myMember: me,
    externalHqMembers: mergedHqMembers,
    externalOrgNodes: companySettings?.extra_settings?.org_chart_nodes || null,
    externalCanPromoteTeamHub:
      isHqAdmin || isDevSuperAdmin || (me?.rank_level ?? 0) >= 4,
    isSurfaceOpen: Boolean(chatDrawerOpen && !isMessengerPage),
    enabled: Boolean(instId && chatDrawerOpen && !isMessengerPage),
    defaultView: "list",
    onUnreadCountChange: () => {
      void refreshChatUnread();
    },
  });

  if (!chatDrawerOpen || isMessengerPage) return null;

  const handleExpandToFullPage = (roomId: string | null, roomName: string) => {
    if (roomId) {
      try {
        sessionStorage.setItem(
          "hq_messenger_open_room",
          JSON.stringify({
            roomId,
            roomName,
            draftText: engine.chatInput || "",
          })
        );
      } catch {
        // ignore
      }
      window.dispatchEvent(
        new CustomEvent("hq:open-messenger-room", {
          detail: {
            roomId,
            roomName,
            draftText: engine.chatInput || "",
          },
        })
      );
    }
    closeChatDrawer();
    router.push(
      roomId
        ? hqHref(`/hq/messenger?roomId=${encodeURIComponent(roomId)}`)
        : hqHref("/hq/messenger")
    );
  };

  return (
    <aside className="print:hidden fixed top-16 right-0 bottom-0 w-full sm:w-[400px] bg-white border-l border-slate-200 shadow-2xl z-40 flex flex-col overflow-hidden">
      <div className="px-4 py-3 bg-slate-900 text-white flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-extrabold">💬 사내 메신저</span>
          {(engine.unreadCount || unreadChatCount) > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold">
              안 읽음{" "}
              {Math.max(engine.unreadCount, unreadChatCount) > 99
                ? "99+"
                : Math.max(engine.unreadCount, unreadChatCount)}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() =>
              handleExpandToFullPage(engine.activeRoomId, engine.activeRoomName)
            }
            className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-[11px] font-bold text-white"
            title="전체화면 메신저로 열기"
          >
            전체화면 ⤢
          </button>
          <button
            type="button"
            onClick={closeChatDrawer}
            className="w-7 h-7 rounded-lg bg-white/10 hover:bg-white/20 flex items-center justify-center text-base leading-none text-slate-200 hover:text-white"
            title="닫기"
          >
            &times;
          </button>
        </div>
      </div>

      <InternalMessengerWorkspaceView
        engine={engine}
        myInstId={instId}
        myName={instName}
        myMember={me}
        layout="drawer"
        onExpandToFullPage={handleExpandToFullPage}
      />
    </aside>
  );
}
