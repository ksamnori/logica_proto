// src/components/parent/ChatWidget.tsx
"use client";

import React, { useState } from "react";
import ParentCounselingWorkspaceView from "@/components/messenger/ParentCounselingWorkspaceView";
import { useParentCounselingEngine } from "@/lib/messenger/useParentCounselingEngine";

export default function ChatWidget({
  parentId,
  authToken,
}: {
  parentId: string;
  authToken: string | null;
}) {
  const [isChatOpen, setIsChatOpen] = useState(false);

  const engine = useParentCounselingEngine({
    actor: "parent",
    actorId: parentId,
    parentAuthToken: authToken,
    isSurfaceOpen: isChatOpen,
    enabled: Boolean(parentId && authToken),
  });

  return (
    <>
      <button
        type="button"
        onClick={() => {
          if (isChatOpen) {
            engine.setActiveRoomId(null);
            engine.setActiveView("list");
          }
          setIsChatOpen(!isChatOpen);
        }}
        className={`fixed w-14 h-14 bg-brand text-white rounded-full shadow-[0_8px_20px_rgba(0,40,100,0.4)] flex items-center justify-center hover:bg-blue-900 transition-transform hover:scale-105 active:scale-95 z-[9999] bottom-6 right-6 sm:bottom-10 sm:right-10 ${
          isChatOpen ? "max-sm:hidden" : ""
        }`}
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
        {engine.unreadCount > 0 && !isChatOpen && (
          <span className="absolute -top-1.5 -right-1.5 min-w-[22px] h-[22px] px-1.5 bg-rose-500 text-white text-xs font-bold rounded-full border-2 border-white flex items-center justify-center shadow-sm pointer-events-none">
            {engine.unreadCount > 99 ? "99+" : engine.unreadCount}
          </span>
        )}
      </button>

      <div
        className={`fixed bg-white flex flex-col z-[9998] transition-opacity duration-200 overscroll-none overflow-hidden
          ${
            isChatOpen
              ? "opacity-100 pointer-events-auto"
              : "opacity-0 pointer-events-none"
          }
          max-sm:inset-0 max-sm:w-full max-sm:h-[100dvh] max-sm:rounded-none
          sm:right-10 sm:bottom-[90px] sm:w-[370px] sm:h-[560px] sm:border sm:border-slate-200 sm:rounded-2xl sm:shadow-2xl sm:origin-bottom-right
        `}
      >
        <div className="bg-brand text-white px-5 py-3.5 flex justify-between items-center shrink-0">
          <h3 className="font-lexend font-bold text-[15px] flex items-center gap-2">
            <span>💬</span>
            <span>학원 및 선생님 상담</span>
          </h3>
          <button
            type="button"
            onClick={() => {
              setIsChatOpen(false);
              engine.setActiveRoomId(null);
              engine.setActiveView("list");
            }}
            className="text-blue-200 hover:text-white transition-colors p-1.5 z-10 relative"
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
                d="M6 18L18 6M6 6l12 12"
              />
            </svg>
          </button>
        </div>

        <ParentCounselingWorkspaceView
          engine={engine}
          actor="parent"
          layout="compact"
        />
      </div>
    </>
  );
}
