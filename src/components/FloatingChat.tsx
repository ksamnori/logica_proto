// src/components/FloatingChat.tsx
"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import InternalMessengerWorkspaceView from "@/components/messenger/InternalMessengerWorkspaceView";
import ParentCounselingWorkspaceView from "@/components/messenger/ParentCounselingWorkspaceView";
import {
  checkStaffMessengerPermission,
  useInternalMessengerEngine,
} from "@/lib/messenger/useInternalMessengerEngine";
import { useParentCounselingEngine } from "@/lib/messenger/useParentCounselingEngine";
import { supabase } from "@/lib/supabase";

export default function FloatingChat({
  instId: propInstId,
  onMicClick,
}: {
  instId?: string;
  onMicClick?: () => void;
}) {
  const pathname = usePathname();
  const router = useRouter();

  const [instId, setInstId] = useState<string>(propInstId || "");
  const [instName, setInstName] = useState<string>("선생님");
  const [tenantId, setTenantId] = useState<string | null>(null);
  const [canUseInternal, setCanUseInternal] = useState(false);
  const [canUseParent, setCanUseParent] = useState(false);

  const [isChatOpen, setIsChatOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<"staff" | "parent">("staff");

  const isOnMessengerPage =
    pathname === "/messenger" || pathname?.startsWith("/messenger/");

  useEffect(() => {
    const resolvedId =
      propInstId ||
      (typeof window !== "undefined"
        ? localStorage.getItem("logica_instructor_id") || ""
        : "");
    if (resolvedId && resolvedId !== instId) {
      setInstId(resolvedId);
    }
  }, [propInstId, instId]);

  useEffect(() => {
    if (!instId) {
      setCanUseInternal(false);
      setCanUseParent(false);
      return;
    }
    let cancelled = false;
    const initPerm = async () => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (cancelled || !session?.user?.id) {
        setCanUseInternal(false);
        setCanUseParent(false);
        return;
      }

      const localName =
        (typeof window !== "undefined"
          ? localStorage.getItem("logica_instructor_name")
          : "") || "선생님";
      const localRole =
        (typeof window !== "undefined"
          ? localStorage.getItem("logica_instructor_role")
          : "") || "";
      const localPos =
        (typeof window !== "undefined"
          ? localStorage.getItem("logica_instructor_position")
          : "") || "";
      const localTenant =
        (typeof window !== "undefined"
          ? localStorage.getItem("logica_tenant_id")
          : "") || "";

      setInstName(localName);
      setTenantId(localTenant || null);

      const perm = await checkStaffMessengerPermission({
        instId,
        role: localRole,
        position: localPos,
        tenantId: localTenant,
      });

      if (cancelled) return;
      setCanUseInternal(perm.canUseInternalChat);
      setCanUseParent(perm.canUseParentChat);
      if (perm.effectiveTenantId) setTenantId(perm.effectiveTenantId);
      if (!perm.canUseParentChat) setActiveTab("staff");
    };
    void initPerm();
    return () => {
      cancelled = true;
    };
  }, [instId]);

  // 브라우저 탭 제목 점멸 알림
  const flashIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const originalTitleRef = useRef<string>("");

  const startFlashing = useCallback(() => {
    if (flashIntervalRef.current || typeof document === "undefined") return;
    if (!originalTitleRef.current) {
      originalTitleRef.current = document.title;
    }
    let isAlt = false;
    flashIntervalRef.current = setInterval(() => {
      document.title = isAlt
        ? "💬 [새 메시지 도착!]"
        : originalTitleRef.current;
      isAlt = !isAlt;
    }, 1000);
  }, []);

  const stopFlashing = useCallback(() => {
    if (flashIntervalRef.current) {
      clearInterval(flashIntervalRef.current);
      flashIntervalRef.current = null;
      if (typeof document !== "undefined" && originalTitleRef.current) {
        document.title = originalTitleRef.current;
      }
    }
  }, []);

  useEffect(() => {
    window.addEventListener("focus", stopFlashing);
    return () => {
      window.removeEventListener("focus", stopFlashing);
      stopFlashing();
    };
  }, [stopFlashing]);

  const internalEngine = useInternalMessengerEngine({
    instId,
    instName,
    myTenantId: tenantId,
    isSurfaceOpen: Boolean(
      isChatOpen && activeTab === "staff" && !isOnMessengerPage
    ),
    enabled: Boolean(instId && canUseInternal && !isOnMessengerPage),
    defaultView: "list",
    onIncomingBackgroundMessage: () => startFlashing(),
  });

  const parentEngine = useParentCounselingEngine({
    actor: "instructor",
    actorId: instId,
    actorName: instName,
    tenantId,
    isSurfaceOpen: Boolean(
      isChatOpen && activeTab === "parent" && !isOnMessengerPage
    ),
    enabled: Boolean(instId && canUseParent && !isOnMessengerPage),
    onIncomingUnread: () => startFlashing(),
  });

  // 플로팅 아이콘 & 팝업 드래그
  const iconRef = useRef<HTMLDivElement>(null);
  const iconPos = useRef({ x: 0, y: 0 });
  const iconDrag = useRef({
    isDragging: false,
    startX: 0,
    startY: 0,
    clickX: 0,
    clickY: 0,
    minX: -9999,
    maxX: 9999,
    minY: -9999,
    maxY: 9999,
    targetNode: null as EventTarget | null,
  });

  const handleIconDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = e.currentTarget.getBoundingClientRect();
    const baseLeft = rect.left - iconPos.current.x;
    const baseTop = rect.top - iconPos.current.y;
    iconDrag.current = {
      isDragging: true,
      startX: e.clientX - iconPos.current.x,
      startY: e.clientY - iconPos.current.y,
      clickX: e.clientX,
      clickY: e.clientY,
      minX: -baseLeft,
      maxX: window.innerWidth - rect.width - baseLeft,
      minY: -baseTop,
      maxY: window.innerHeight - rect.height - baseTop,
      targetNode: e.target,
    };
  };

  const handleIconMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!iconDrag.current.isDragging || !iconRef.current) return;
    const nextX = Math.max(
      iconDrag.current.minX,
      Math.min(
        e.clientX - iconDrag.current.startX,
        iconDrag.current.maxX
      )
    );
    const nextY = Math.max(
      iconDrag.current.minY,
      Math.min(
        e.clientY - iconDrag.current.startY,
        iconDrag.current.maxY
      )
    );
    iconPos.current = { x: nextX, y: nextY };
    iconRef.current.style.transform = `translate(${nextX}px, ${nextY}px)`;
  };

  const handleIconUp = (e: React.PointerEvent<HTMLDivElement>) => {
    iconDrag.current.isDragging = false;
    e.currentTarget.releasePointerCapture(e.pointerId);
    if (
      Math.abs(e.clientX - iconDrag.current.clickX) < 5 &&
      Math.abs(e.clientY - iconDrag.current.clickY) < 5
    ) {
      const target = iconDrag.current.targetNode as HTMLElement | null;
      if (target?.closest(".chat-btn") && canUseInternal) {
        stopFlashing();
        setIsChatOpen((prev) => !prev);
      } else if (target?.closest(".mic-btn") && onMicClick) {
        onMicClick();
      }
    }
  };

  const panelRef = useRef<HTMLDivElement>(null);
  const panelPos = useRef({ x: 0, y: 0 });
  const panelDrag = useRef({
    isDragging: false,
    startX: 0,
    startY: 0,
    minX: -9999,
    maxX: 9999,
    minY: -9999,
    maxY: 9999,
  });

  const handlePanelDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.isPrimary || !panelRef.current) return;
    if ((e.target as HTMLElement | null)?.closest("button")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = panelRef.current.getBoundingClientRect();
    const baseLeft = rect.left - panelPos.current.x;
    const baseTop = rect.top - panelPos.current.y;
    panelDrag.current = {
      isDragging: true,
      startX: e.clientX - panelPos.current.x,
      startY: e.clientY - panelPos.current.y,
      minX: -baseLeft,
      maxX: Math.max(-baseLeft, window.innerWidth - rect.width - baseLeft),
      minY: -baseTop,
      maxY: Math.max(-baseTop, window.innerHeight - rect.height - baseTop),
    };
  };

  const handlePanelMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!panelDrag.current.isDragging || !panelRef.current || !e.isPrimary) {
      return;
    }
    const nextX = Math.max(
      panelDrag.current.minX,
      Math.min(e.clientX - panelDrag.current.startX, panelDrag.current.maxX)
    );
    const nextY = Math.max(
      panelDrag.current.minY,
      Math.min(e.clientY - panelDrag.current.startY, panelDrag.current.maxY)
    );
    panelPos.current = { x: nextX, y: nextY };
    panelRef.current.style.transform = `translate(${nextX}px, ${nextY}px) scale(${
      isChatOpen ? 1 : 0.95
    })`;
  };

  const handlePanelUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.isPrimary) return;
    panelDrag.current.isDragging = false;
    e.currentTarget.releasePointerCapture(e.pointerId);
  };

  if (isOnMessengerPage) return null;

  const totalUnread = internalEngine.unreadCount + parentEngine.unreadCount;

  const openFullMessenger = (roomId?: string | null) => {
    setIsChatOpen(false);
    const params = new URLSearchParams();
    params.set("tab", activeTab);
    if (roomId) params.set("room", roomId);
    router.push(`/messenger?${params.toString()}`);
  };

  return (
    <>
      <div
        ref={iconRef}
        onPointerDown={handleIconDown}
        onPointerMove={handleIconMove}
        onPointerUp={handleIconUp}
        onPointerCancel={handleIconUp}
        style={{ touchAction: "none" }}
        className="fixed bottom-6 right-6 sm:bottom-10 sm:right-10 flex flex-col items-center gap-3 z-[9999] cursor-grab active:cursor-grabbing allow-guest-interaction"
      >
        {onMicClick && (
          <button
            type="button"
            className="mic-btn w-12 h-12 bg-rose-500 text-white rounded-full shadow-[0_4px_15px_rgba(243,24,71,0.5)] flex items-center justify-center hover:bg-rose-600 hover:scale-105 transition-all"
            title="AI 실시간 음성 녹음"
          >
            <svg
              className="w-5 h-5 pointer-events-none"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"
              />
            </svg>
          </button>
        )}

        {canUseInternal && (
          <button
            type="button"
            className="chat-btn w-14 h-14 bg-brand text-white rounded-full shadow-[0_8px_20px_rgba(0,40,100,0.4)] flex items-center justify-center hover:bg-blue-900 transition-colors relative"
            title="메신저 열기"
          >
            <svg
              className="w-7 h-7 pointer-events-none"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
              />
            </svg>
            {totalUnread > 0 && !isChatOpen && (
              <span className="absolute -top-1.5 -right-1.5 min-w-[22px] h-[22px] px-1.5 bg-rose-500 text-white text-xs font-bold rounded-full border-2 border-white flex items-center justify-center shadow-sm pointer-events-none">
                {totalUnread > 99 ? "99+" : totalUnread}
              </span>
            )}
          </button>
        )}
      </div>

      {canUseInternal && (
        <div
          ref={panelRef}
          className={`fixed bottom-[90px] right-6 sm:bottom-10 sm:right-[110px] w-[380px] h-[680px] max-h-[85vh] max-w-[calc(100vw-32px)] bg-white rounded-2xl shadow-[0_15px_40px_rgba(0,0,0,0.22)] flex flex-col overflow-hidden border border-slate-200 z-[9998] transition-opacity duration-200 allow-guest-interaction ${
            isChatOpen
              ? "opacity-100 pointer-events-auto"
              : "opacity-0 pointer-events-none"
          }`}
          style={{
            transform: `translate(${panelPos.current.x}px, ${panelPos.current.y}px) scale(${
              isChatOpen ? 1 : 0.95
            })`,
            transformOrigin: "bottom right",
          }}
        >
          {/* 상단 드래그 헤더 & 도메인 전환 */}
          <div
            onPointerDown={handlePanelDown}
            onPointerMove={handlePanelMove}
            onPointerUp={handlePanelUp}
            onPointerCancel={handlePanelUp}
            style={{ touchAction: "none" }}
            className="bg-slate-900 text-white px-3.5 py-2.5 flex items-center justify-between gap-2 shrink-0 cursor-move select-none"
          >
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setActiveTab("staff")}
                className={`px-2.5 py-1 rounded-lg text-xs font-extrabold transition-colors flex items-center gap-1 ${
                  activeTab === "staff"
                    ? "bg-white text-slate-900"
                    : "text-slate-300 hover:bg-white/10"
                }`}
              >
                <span>사내 메신저</span>
                {internalEngine.unreadCount > 0 && (
                  <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold leading-none">
                    {internalEngine.unreadCount}
                  </span>
                )}
              </button>

              {canUseParent && (
                <button
                  type="button"
                  onClick={() => setActiveTab("parent")}
                  className={`px-2.5 py-1 rounded-lg text-xs font-extrabold transition-colors flex items-center gap-1 ${
                    activeTab === "parent"
                      ? "bg-white text-slate-900"
                      : "text-slate-300 hover:bg-white/10"
                  }`}
                >
                  <span>학부모 상담</span>
                  {parentEngine.unreadCount > 0 && (
                    <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold leading-none">
                      {parentEngine.unreadCount}
                    </span>
                  )}
                </button>
              )}
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() =>
                  openFullMessenger(
                    activeTab === "staff"
                      ? internalEngine.activeRoomId
                      : parentEngine.activeRoomId
                  )
                }
                className="px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-[11px] font-bold text-white"
                title="큰 화면(/messenger)에서 열기"
              >
                ⤢
              </button>
              <button
                type="button"
                onClick={() => setIsChatOpen(false)}
                className="w-7 h-7 rounded-lg bg-white/10 hover:bg-white/20 flex items-center justify-center text-base leading-none"
                title="최소화"
              >
                &times;
              </button>
            </div>
          </div>

          {activeTab === "staff" ? (
            <InternalMessengerWorkspaceView
              engine={internalEngine}
              myInstId={instId}
              myName={instName}
              layout="drawer"
              onExpandToFullPage={(rId) => openFullMessenger(rId)}
            />
          ) : (
            <ParentCounselingWorkspaceView
              engine={parentEngine}
              actor="instructor"
              layout="compact"
            />
          )}
        </div>
      )}
    </>
  );
}
