// src/components/hq/messenger/HqDraggableRoomList.tsx
"use client";

import React, { useMemo, useState } from "react";
import { getChatMessagePreview } from "@/lib/hq/chatMessageHelper";
import type { HqChatUserRoomPrefs } from "@/lib/hq/messengerHubTypes";

type RoomSectionKey = "TEAM_HUB" | "PINNED" | "NORMAL";

interface Props {
  rooms: any[];
  activeRoomId: string | null;
  teamHubIds: string[];
  userPrefs: HqChatUserRoomPrefs;
  onOpenRoom: (roomId: string, displayTitle: string) => void;
  onDeleteRoom: (roomId: string, e: React.MouseEvent) => void;
  onTogglePinRoom: (roomId: string, pinned: boolean) => void;
  onSaveSectionOrder: (section: RoomSectionKey, order: string[]) => void;
  onStartNewChat: () => void;
}

function applyCustomOrder(
  list: any[],
  customOrder: string[],
  fallbackOrder?: string[]
): any[] {
  const rankMap = new Map<string, number>();
  customOrder.forEach((id, idx) => rankMap.set(String(id), idx));
  const fbMap = new Map<string, number>();
  (fallbackOrder || []).forEach((id, idx) => fbMap.set(String(id), idx));

  return [...list].sort((a, b) => {
    const aId = String(a.room_id);
    const bId = String(b.room_id);
    const aRank = rankMap.has(aId) ? rankMap.get(aId)! : Number.MAX_SAFE_INTEGER;
    const bRank = rankMap.has(bId) ? rankMap.get(bId)! : Number.MAX_SAFE_INTEGER;
    if (aRank !== bRank) return aRank - bRank;

    if (fbMap.size > 0) {
      const aFb = fbMap.has(aId) ? fbMap.get(aId)! : Number.MAX_SAFE_INTEGER;
      const bFb = fbMap.has(bId) ? fbMap.get(bId)! : Number.MAX_SAFE_INTEGER;
      if (aFb !== bFb) return aFb - bFb;
    }

    const aTime = a.latestMsg
      ? new Date(a.latestMsg.created_at).getTime()
      : new Date(a.internal_chat_room?.created_at || 0).getTime();
    const bTime = b.latestMsg
      ? new Date(b.latestMsg.created_at).getTime()
      : new Date(b.internal_chat_room?.created_at || 0).getTime();
    return bTime - aTime;
  });
}

export default function HqDraggableRoomList({
  rooms,
  activeRoomId,
  teamHubIds,
  userPrefs,
  onOpenRoom,
  onDeleteRoom,
  onTogglePinRoom,
  onSaveSectionOrder,
  onStartNewChat,
}: Props) {
  const [dragging, setDragging] = useState<{
    roomId: string;
    section: RoomSectionKey;
  } | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  const teamHubSet = useMemo(
    () => new Set(teamHubIds.map(String)),
    [teamHubIds]
  );
  const pinnedSet = useMemo(
    () => new Set((userPrefs.pinnedRoomIds || []).map(String)),
    [userPrefs.pinnedRoomIds]
  );

  const { teamHubRooms, pinnedRooms, normalRooms } = useMemo(() => {
    const hubs: any[] = [];
    const pins: any[] = [];
    const normals: any[] = [];

    rooms.forEach((r) => {
      const id = String(r.room_id);
      if (teamHubSet.has(id)) {
        hubs.push(r);
      } else if (pinnedSet.has(id)) {
        pins.push(r);
      } else {
        normals.push(r);
      }
    });

    return {
      teamHubRooms: applyCustomOrder(hubs, userPrefs.teamHubOrder || [], teamHubIds),
      pinnedRooms: applyCustomOrder(
        pins,
        userPrefs.pinnedOrder || [],
        userPrefs.pinnedRoomIds
      ),
      normalRooms: applyCustomOrder(normals, userPrefs.normalOrder || []),
    };
  }, [rooms, teamHubSet, pinnedSet, userPrefs, teamHubIds]);

  const handleDropOnCard = (
    targetRoomId: string,
    section: RoomSectionKey,
    sectionList: any[]
  ) => {
    if (!dragging || dragging.section !== section) {
      setDragging(null);
      setDragOverId(null);
      return;
    }
    if (dragging.roomId === targetRoomId) {
      setDragging(null);
      setDragOverId(null);
      return;
    }
    const ids = sectionList.map((r) => String(r.room_id));
    const fromIdx = ids.indexOf(dragging.roomId);
    const toIdx = ids.indexOf(targetRoomId);
    if (fromIdx < 0 || toIdx < 0) {
      setDragging(null);
      setDragOverId(null);
      return;
    }
    const nextIds = [...ids];
    const [moved] = nextIds.splice(fromIdx, 1);
    nextIds.splice(toIdx, 0, moved);

    onSaveSectionOrder(section, nextIds);
    setDragging(null);
    setDragOverId(null);
  };

  if (rooms.length === 0) {
    return (
      <div className="text-center py-20 flex flex-col items-center gap-3">
        <span className="text-slate-400 font-bold text-xs">
          진행중인 대화가 없습니다.
        </span>
        <button
          type="button"
          onClick={onStartNewChat}
          className="bg-slate-800 hover:bg-slate-900 text-white font-bold px-4 py-2.5 rounded-xl text-xs"
        >
          조직도에서 대화 시작
        </button>
      </div>
    );
  }

  const renderRoomCard = (
    r: any,
    section: RoomSectionKey,
    sectionList: any[]
  ) => {
    const rId = String(r.room_id);
    const isHub = section === "TEAM_HUB";
    const isPinned = section === "PINNED";
    const isDraggingThis = dragging?.roomId === rId;
    const isDragOverThis =
      dragOverId === rId &&
      dragging?.section === section &&
      dragging?.roomId !== rId;

    const previewText = r.latestMsg
      ? getChatMessagePreview(r.latestMsg.content, 26)
      : "대화 내역이 없습니다.";

    return (
      <div
        key={rId}
        draggable
        onDragStart={(e) => {
          setDragging({ roomId: rId, section });
          e.dataTransfer.effectAllowed = "move";
          try {
            e.dataTransfer.setData("text/plain", rId);
          } catch {
            // ignore
          }
        }}
        onDragOver={(e) => {
          if (dragging?.section !== section) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          if (dragOverId !== rId) setDragOverId(rId);
        }}
        onDragLeave={() => {
          if (dragOverId === rId) setDragOverId(null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          handleDropOnCard(rId, section, sectionList);
        }}
        onDragEnd={() => {
          setDragging(null);
          setDragOverId(null);
        }}
        onClick={() => onOpenRoom(r.room_id, r.displayTitle)}
        className={`p-3 rounded-xl border transition-all flex items-center gap-2.5 cursor-pointer group relative ${
          isDraggingThis ? "opacity-45 scale-[0.98]" : ""
        } ${
          isDragOverThis
            ? "border-brand ring-2 ring-brand/40 bg-blue-50/40"
            : activeRoomId === r.room_id
              ? isHub
                ? "bg-indigo-50/60 border-indigo-400 ring-1 ring-indigo-300"
                : "bg-white border-brand ring-1 ring-brand/30"
              : isHub
                ? "bg-gradient-to-r from-indigo-50/40 to-white border-indigo-200/80 hover:border-indigo-400"
                : "bg-white border-slate-200 hover:border-slate-400"
        }`}
      >
        {/* 드래그 핸들 */}
        <span
          title="드래그하여 순서 변경"
          className="text-slate-300 group-hover:text-slate-500 cursor-grab active:cursor-grabbing text-[11px] leading-none shrink-0 select-none"
          onClick={(e) => e.stopPropagation()}
        >
          ⋮⋮
        </span>

        <div className="relative shrink-0 w-9 h-9">
          <div
            className={`relative w-full h-full rounded-full flex justify-center items-center font-bold text-xs overflow-hidden border ${
              isHub
                ? "bg-indigo-600 text-white border-indigo-500"
                : "bg-slate-100 border-slate-200 text-slate-500"
            }`}
          >
            <span>
              {isHub
                ? "🏛️"
                : r.internal_chat_room?.room_type === "GROUP"
                  ? "👥"
                  : "💬"}
            </span>
            {!isHub &&
              r.internal_chat_room?.room_type !== "GROUP" &&
              r.displayAvatar && (
                <img
                  src={r.displayAvatar}
                  alt="profile"
                  className="absolute inset-0 w-full h-full object-cover"
                  onError={(e) => {
                    e.currentTarget.style.display = "none";
                  }}
                />
              )}
          </div>
          {r.unreadCount > 0 && (
            <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 bg-rose-500 text-white text-[10px] font-extrabold rounded-full border border-white flex items-center justify-center">
              {r.unreadCount > 99 ? "99+" : r.unreadCount}
            </span>
          )}
        </div>

        <div className="flex flex-col min-w-0 flex-1">
          <div className="flex justify-between items-center gap-1">
            <div className="flex items-center gap-1 min-w-0">
              {isPinned && (
                <span className="text-[10px] shrink-0" title="상단 고정됨">
                  📌
                </span>
              )}
              <span className="font-bold text-slate-800 text-xs truncate">
                {r.displayTitle}
              </span>
            </div>
            {r.latestMsg && (
              <span className="text-[10px] font-semibold text-slate-400 shrink-0">
                {new Date(r.latestMsg.created_at).toLocaleDateString("ko-KR", {
                  month: "short",
                  day: "numeric",
                })}
              </span>
            )}
          </div>
          <span
            className={`text-[11px] mt-0.5 truncate ${
              r.unreadCount > 0
                ? "text-slate-900 font-bold"
                : "text-slate-500"
            }`}
          >
            {previewText}
          </span>
        </div>

        <div className="flex items-center gap-0.5 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity">
          {!isHub && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onTogglePinRoom(rId, !isPinned);
              }}
              className={`p-1 rounded hover:bg-slate-100 text-[11px] ${
                isPinned ? "text-amber-600" : "text-slate-400 hover:text-amber-600"
              }`}
              title={isPinned ? "상단 고정 해제" : "목록 상단에 고정"}
            >
              📌
            </button>
          )}
          <button
            type="button"
            onClick={(e) => onDeleteRoom(r.room_id, e)}
            className="p-1 rounded hover:bg-rose-50 text-slate-300 hover:text-rose-500 text-xs font-bold"
            title="대화방 나가기"
          >
            ✕
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* 1. 팀 허브 섹션 (무조건 최상단) */}
      {teamHubRooms.length > 0 && (
        <section className="space-y-1.5">
          <div className="px-1 flex items-center justify-between text-[10.5px] font-extrabold text-indigo-700">
            <span className="flex items-center gap-1">
              <span>🏛️</span>
              <span>팀 허브 ({teamHubRooms.length})</span>
            </span>
            {teamHubRooms.length > 1 && (
              <span className="text-[10px] font-semibold text-slate-400">
                드래그로 순서 변경
              </span>
            )}
          </div>
          <div className="space-y-1.5">
            {teamHubRooms.map((r) =>
              renderRoomCard(r, "TEAM_HUB", teamHubRooms)
            )}
          </div>
        </section>
      )}

      {/* 2. 상단 고정 대화방 섹션 */}
      {pinnedRooms.length > 0 && (
        <section className="space-y-1.5">
          <div className="px-1 flex items-center justify-between text-[10.5px] font-extrabold text-amber-700">
            <span className="flex items-center gap-1">
              <span>📌</span>
              <span>상단 고정 ({pinnedRooms.length})</span>
            </span>
            {pinnedRooms.length > 1 && (
              <span className="text-[10px] font-semibold text-slate-400">
                드래그로 순서 변경
              </span>
            )}
          </div>
          <div className="space-y-1.5">
            {pinnedRooms.map((r) => renderRoomCard(r, "PINNED", pinnedRooms))}
          </div>
        </section>
      )}

      {/* 3. 일반 대화방 섹션 */}
      {normalRooms.length > 0 && (
        <section className="space-y-1.5">
          <div className="px-1 flex items-center justify-between text-[10.5px] font-extrabold text-slate-500">
            <span>💬 일반 대화방 ({normalRooms.length})</span>
            {(userPrefs.normalOrder || []).length > 0 ? (
              <button
                type="button"
                onClick={() => onSaveSectionOrder("NORMAL", [])}
                className="text-[10px] font-bold text-brand hover:underline"
                title="사용자 지정 순서를 초기화하고 최신 메시지순으로 되돌립니다"
              >
                최신순 초기화
              </button>
            ) : (
              normalRooms.length > 1 && (
                <span className="text-[10px] font-semibold text-slate-400">
                  드래그로 순서 변경
                </span>
              )
            )}
          </div>
          <div className="space-y-1.5">
            {normalRooms.map((r) => renderRoomCard(r, "NORMAL", normalRooms))}
          </div>
        </section>
      )}
    </div>
  );
}
