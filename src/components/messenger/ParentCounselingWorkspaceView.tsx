// src/components/messenger/ParentCounselingWorkspaceView.tsx
"use client";

import React, { useEffect, useRef, useState } from "react";
import ChatBubbleBody from "@/components/hq/messenger/ChatBubbleBody";
import {
  formatDateDivider,
  getChatMessagePreview,
  sameCalendarDay,
  scrollToChatMessageElement,
  useChatAutoScrollToBottom,
} from "@/lib/hq/chatMessageHelper";
import type {
  CounselingActorType,
  ParentCounselingEngine,
} from "@/lib/messenger/useParentCounselingEngine";

export interface ParentCounselingWorkspaceProps {
  engine: ParentCounselingEngine;
  actor: CounselingActorType;
  layout: "desktop" | "compact" | "mobile";
  onMobileRoomOpenChange?: (isOpen: boolean) => void;
}

function formatShortTime(iso?: string | null): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleTimeString("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function ParentCounselingWorkspaceView({
  engine,
  actor,
  layout,
  onMobileRoomOpenChange,
}: ParentCounselingWorkspaceProps) {
  const isCompact = layout === "compact" || layout === "mobile";
  const [rightTab, setRightTab] = useState<"list" | "new">("list");
  const scrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isInsideRoom =
    engine.activeView === "room" && Boolean(engine.activeRoomId);

  useEffect(() => {
    onMobileRoomOpenChange?.(isInsideRoom);
  }, [isInsideRoom, onMobileRoomOpenChange]);

  useChatAutoScrollToBottom(
    scrollRef,
    isInsideRoom ? engine.activeRoomId : null,
    engine.messages.length,
    `${engine.isPeerTyping}`
  );

  // 교직원용: 상담 목록 + 반별 원생·학부모 선택 패널
  const renderInstructorListOrDirectory = (
    tab: "list" | "new",
    onSwitchTab: (next: "list" | "new") => void
  ) => (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-slate-50">
      <div className="shrink-0 grid grid-cols-2 gap-1 p-2 bg-white border-b border-slate-200">
        <button
          type="button"
          onClick={() => onSwitchTab("list")}
          className={`py-2 px-3 rounded-xl text-xs font-extrabold transition-all flex items-center justify-center gap-1.5 ${
            tab === "list"
              ? "bg-brand text-white shadow-xs"
              : "text-slate-600 hover:bg-slate-100"
          }`}
        >
          <span>👨‍👩‍👧 진행 중인 상담</span>
          {engine.unreadCount > 0 && (
            <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold leading-none">
              {engine.unreadCount > 99 ? "99+" : engine.unreadCount}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => {
            onSwitchTab("new");
            void engine.showNewCounselingView();
          }}
          className={`py-2 px-3 rounded-xl text-xs font-extrabold transition-all ${
            tab === "new"
              ? "bg-brand text-white shadow-xs"
              : "text-slate-600 hover:bg-slate-100"
          }`}
        >
          + 새 학부모 상담
        </button>
      </div>

      {tab === "list" ? (
        <div className="flex-1 overflow-y-auto custom-scroll p-2.5 space-y-2">
          {engine.rooms.length === 0 ? (
            <div className="py-14 text-center text-xs font-bold text-slate-400">
              진행 중인 학부모 상담이 없습니다.
              <br />
              우측 상단 [+ 새 학부모 상담]에서 원생을 선택해 보세요.
            </div>
          ) : (
            engine.rooms.map((r) => {
              const active = String(engine.activeRoomId) === String(r.room_id);
              const preview = r.latestMsg
                ? getChatMessagePreview(r.latestMsg.content, 44)
                : "대화 내역 없음";
              return (
                <div
                  key={r.room_id}
                  onClick={() => void engine.openRoom(r.room_id, r.displayTitle)}
                  className={`p-3 rounded-xl border transition-all cursor-pointer flex items-center justify-between gap-2.5 ${
                    active
                      ? "bg-blue-50/80 border-brand shadow-2xs"
                      : "bg-white border-slate-200 hover:border-slate-300"
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-10 h-10 rounded-full bg-amber-50 border border-amber-200 flex items-center justify-center text-base shrink-0">
                      👨‍👩‍👧
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-extrabold text-slate-900 truncate">
                          {r.displayTitle}
                        </span>
                        {r.displaySubtitle && (
                          <span className="text-[10px] font-semibold text-slate-400">
                            {r.displaySubtitle}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-500 truncate mt-0.5">
                        {preview}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {r.unreadCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold">
                        {r.unreadCount}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={(e) => void engine.deleteRoom(r.room_id, e)}
                      className="text-slate-300 hover:text-rose-500 text-sm px-1"
                      title="상담방 삭제"
                    >
                      &times;
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
          <div className="p-2.5 bg-white border-b border-slate-200 shrink-0">
            <input
              type="text"
              value={engine.searchKeyword}
              onChange={(e) => engine.setSearchKeyword(e.target.value)}
              placeholder="학생 이름 · 연락처 · 반 이름 검색..."
              className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold outline-none focus:bg-white focus:border-brand"
            />
          </div>

          <div className="flex-1 overflow-y-auto custom-scroll p-2.5 space-y-2">
            {engine.loadingDirectory ? (
              <div className="py-12 text-center text-xs font-bold text-slate-400">
                재원생 학부모 목록을 불러오는 중입니다...
              </div>
            ) : Object.keys(engine.groupedStudentsByClass).length === 0 ? (
              <div className="py-12 text-center text-xs font-bold text-slate-400">
                연결 가능한 재원생 학부모 정보가 없습니다.
              </div>
            ) : (
              Object.entries(engine.groupedStudentsByClass).map(
                ([className, list]) => {
                  const isExpanded =
                    Boolean(engine.searchKeyword.trim()) ||
                    engine.expandedClasses.includes(className);
                  return (
                    <div
                      key={className}
                      className="bg-white rounded-xl border border-slate-200 overflow-hidden"
                    >
                      <button
                        type="button"
                        onClick={() => engine.toggleClassExpand(className)}
                        className="w-full px-3 py-2.5 flex items-center justify-between text-left hover:bg-slate-50"
                      >
                        <span className="text-xs font-extrabold text-slate-800">
                          📚 {className}{" "}
                          <span className="text-slate-400 font-bold">
                            ({list.length}명)
                          </span>
                        </span>
                        <span className="text-xs text-slate-400">
                          {isExpanded ? "▲" : "▼"}
                        </span>
                      </button>

                      {isExpanded && (
                        <div className="border-t border-slate-100 divide-y divide-slate-100">
                          {list.map((st) => (
                            <button
                              key={`${className}-${st.student_id}`}
                              type="button"
                              onClick={() =>
                                void engine.startRoomWithParent(
                                  st.parent_id,
                                  st.name
                                )
                              }
                              className="w-full px-3.5 py-2.5 flex items-center justify-between hover:bg-blue-50/50 text-left transition-colors"
                            >
                              <div>
                                <div className="text-xs font-bold text-slate-900">
                                  {st.name} 학생 학부모님
                                </div>
                                {st.parentPhone && (
                                  <div className="text-[11px] text-slate-400">
                                    {st.parentPhone}
                                  </div>
                                )}
                              </div>
                              <span className="px-2.5 py-1 rounded-lg bg-brand/10 text-brand text-[11px] font-extrabold">
                                상담 열기
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                }
              )
            )}
          </div>
        </div>
      )}
    </div>
  );

  // 학부모 전용 목록 뷰 (담당 선생님 가로 선택 바 + 진행 중 대화)
  const renderParentListView = () => (
    <div className="flex-1 flex flex-col overflow-hidden bg-slate-50">
      <div className="shrink-0 p-3 pb-2 border-b border-slate-200 bg-white shadow-2xs">
        <h4 className="text-xs font-extrabold text-brand mb-2 flex items-center gap-1">
          <span>👩‍🏫</span>
          <span>상담 가능한 선생님</span>
        </h4>
        <div className="flex gap-3 overflow-x-auto custom-scroll pb-1 px-0.5">
          {engine.availableStaff.length === 0 ? (
            <div className="text-xs text-slate-400 py-2">
              현재 배정된 담당 선생님이 없습니다.
            </div>
          ) : (
            engine.availableStaff.map((staff) => (
              <button
                key={staff.instructor_id}
                type="button"
                onClick={() =>
                  void engine.startRoomWithStaff(
                    staff.instructor_id,
                    `${staff.name} ${staff.formattedPosition}`,
                    staff.avatarUrl
                  )
                }
                className="flex flex-col items-center gap-1 shrink-0 w-14 group"
              >
                <div className="relative w-11 h-11 rounded-full bg-brand/5 border border-brand/15 flex items-center justify-center text-brand text-sm font-extrabold group-hover:bg-brand group-hover:text-white transition-colors overflow-hidden">
                  <span>{staff.name.slice(1) || staff.name}</span>
                  {staff.avatarUrl && (
                    <img
                      src={staff.avatarUrl}
                      alt={staff.name}
                      className="absolute inset-0 w-full h-full object-cover"
                      onError={(e) => {
                        e.currentTarget.style.display = "none";
                      }}
                    />
                  )}
                </div>
                <span className="text-[11px] font-bold text-slate-700 truncate w-full text-center group-hover:text-brand">
                  {staff.name} {staff.formattedPosition}
                </span>
              </button>
            ))
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto custom-scroll p-3 space-y-2">
        <h4 className="text-xs font-bold text-slate-400 px-1">진행 중인 대화</h4>
        {engine.rooms.length === 0 ? (
          <div className="text-center py-10 text-slate-400 font-bold text-xs leading-relaxed">
            진행 중인 상담 대화가 없습니다.
            <br />
            위에서 선생님을 선택해 대화를 시작해 보세요.
          </div>
        ) : (
          engine.rooms.map((r) => {
            const preview = r.latestMsg
              ? getChatMessagePreview(r.latestMsg.content, 36)
              : "대화 내역 없음";
            return (
              <div
                key={r.room_id}
                onClick={() =>
                  void engine.openRoom(
                    r.room_id,
                    r.displayTitle,
                    r.displayAvatar
                  )
                }
                className="bg-white p-3 rounded-xl border border-slate-200 shadow-2xs hover:border-brand transition-all flex items-center justify-between cursor-pointer"
              >
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <div className="relative w-10 h-10 bg-slate-100 rounded-full flex items-center justify-center text-base shrink-0 border border-slate-200 overflow-hidden">
                    <span>👨‍🏫</span>
                    {r.displayAvatar && (
                      <img
                        src={r.displayAvatar}
                        alt={r.displayTitle}
                        className="absolute inset-0 w-full h-full object-cover"
                        onError={(e) => {
                          e.currentTarget.style.display = "none";
                        }}
                      />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-extrabold text-slate-800 truncate">
                      {r.displayTitle}
                    </div>
                    <div className="text-[11px] text-slate-500 truncate mt-0.5">
                      {preview}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {r.unreadCount > 0 && (
                    <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold">
                      {r.unreadCount}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={(e) => void engine.deleteRoom(r.room_id, e)}
                    className="text-slate-300 hover:text-rose-500 text-sm px-1"
                  >
                    &times;
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );

  // 공통 상담방 메시지 뷰
  const renderCounselingRoomView = () => {
    if (!engine.activeRoomId) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-slate-50/70">
          <div className="w-14 h-14 rounded-2xl bg-white border border-slate-200 shadow-2xs flex items-center justify-center text-2xl mb-3">
            👨‍👩‍👧
          </div>
          <h3 className="text-sm font-extrabold text-slate-800">
            학부모 상담 대화방을 선택하거나 새 상담을 시작하세요
          </h3>
          <p className="text-xs text-slate-400 mt-1">
            PC 큰 화면과 플로팅 창, 모바일에서 모두 실시간으로 연동됩니다
          </p>
        </div>
      );
    }

    return (
      <div
        className="flex-1 flex flex-col min-w-0 min-h-0 relative bg-slate-50"
        onDragEnter={engine.handleDragEnter}
        onDragOver={engine.handleDragOver}
        onDragLeave={engine.handleDragLeave}
        onDrop={(e) => void engine.handleDrop(e)}
      >
        {engine.isFileDragging && (
          <div className="absolute inset-2 z-30 rounded-2xl border-2 border-dashed border-brand bg-blue-50/90 flex flex-col items-center justify-center pointer-events-none">
            <div className="text-3xl mb-1">📎</div>
            <div className="text-xs font-extrabold text-brand">
              여기에 사진·파일을 놓아 전송하세요
            </div>
          </div>
        )}

        <div className="shrink-0 px-3.5 py-2.5 bg-white border-b border-slate-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {isCompact && (
              <button
                type="button"
                onClick={() => {
                  engine.setActiveView("list");
                  engine.setActiveRoomId(null);
                }}
                className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-600 font-bold text-xs shrink-0"
              >
                ←
              </button>
            )}
            <div className="w-8 h-8 rounded-full bg-brand/10 flex items-center justify-center text-sm shrink-0 overflow-hidden">
              {engine.activePeerAvatar ? (
                <img
                  src={engine.activePeerAvatar}
                  alt={engine.activePeerName}
                  className="w-full h-full object-cover"
                />
              ) : (
                <span>{actor === "parent" ? "👨‍🏫" : "👨‍👩‍👧"}</span>
              )}
            </div>
            <h3 className="text-sm font-extrabold text-slate-900 truncate">
              {engine.activePeerName}
            </h3>
          </div>
        </div>

        <div
          ref={scrollRef}
          className="flex-1 overflow-y-auto custom-scroll p-3.5 space-y-2.5"
        >
          {engine.messages.length === 0 ? (
            <div className="py-14 text-center text-xs font-bold text-slate-400">
              상담 메시지를 입력해 대화를 시작해 보세요.
            </div>
          ) : (
            engine.messages.map((msg, idx) => {
              const showDate = !sameCalendarDay(
                engine.messages[idx - 1]?.created_at,
                msg.created_at
              );
              const isMine = msg.sender_type === actor;
              return (
                <React.Fragment key={msg.message_id}>
                  {showDate && (
                    <div className="flex justify-center my-2">
                      <span className="px-3 py-0.5 rounded-full bg-slate-200/80 text-slate-600 text-[10px] font-bold">
                        {formatDateDivider(msg.created_at)}
                      </span>
                    </div>
                  )}
                  <div
                    id={`chat-msg-${msg.message_id}`}
                    data-chat-message-id={msg.message_id}
                    className={`group flex flex-col ${
                      isMine ? "items-end" : "items-start"
                    }`}
                  >
                    <div
                      className={`flex items-end gap-1.5 max-w-[82%] ${
                        isMine ? "flex-row-reverse" : "flex-row"
                      }`}
                    >
                      <div
                        className={`px-3.5 py-2.5 rounded-2xl text-[13px] shadow-2xs ${
                          isMine
                            ? "bg-brand text-white rounded-tr-sm"
                            : "bg-white text-slate-800 border border-slate-200 rounded-tl-sm"
                        }`}
                      >
                        <ChatBubbleBody
                          content={msg.content}
                          tone={isMine ? "dark" : "light"}
                          compact={isCompact}
                          onJumpToMessage={scrollToChatMessageElement}
                        />
                      </div>
                      <div
                        className={`flex flex-col text-[10px] shrink-0 ${
                          isMine ? "items-end" : "items-start"
                        }`}
                      >
                        {isMine && !msg.is_read && (
                          <span className="font-extrabold text-amber-500 leading-none mb-0.5">
                            1
                          </span>
                        )}
                        <span className="text-slate-400 whitespace-nowrap">
                          {formatShortTime(msg.created_at)}
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        engine.setReplyTarget({
                          id: String(msg.message_id),
                          sender: isMine
                            ? "나"
                            : engine.activePeerName || "상대방",
                          text: getChatMessagePreview(msg.content, 80),
                        })
                      }
                      className="opacity-0 group-hover:opacity-100 transition-opacity mt-1 px-1.5 py-0.5 rounded bg-white border border-slate-200 text-[10px] font-bold text-slate-500 hover:text-brand"
                    >
                      답장
                    </button>
                  </div>
                </React.Fragment>
              );
            })
          )}

          {engine.isPeerTyping && (
            <div className="text-[11px] font-bold text-slate-400 px-2 animate-pulse">
              ✍️ {engine.activePeerName} 님이 입력 중...
            </div>
          )}
        </div>

        <div className="shrink-0 bg-white border-t border-slate-200 p-2.5">
          {engine.replyTarget && (
            <div className="mb-2 px-3 py-1.5 rounded-xl bg-slate-100 border border-slate-200 flex items-center justify-between gap-2 text-xs">
              <div className="min-w-0">
                <span className="font-extrabold text-brand mr-1.5">
                  ↩ {engine.replyTarget.sender}에게 답장:
                </span>
                <span className="text-slate-600 truncate">
                  {engine.replyTarget.text}
                </span>
              </div>
              <button
                type="button"
                onClick={() => engine.setReplyTarget(null)}
                className="text-slate-400 hover:text-slate-700 font-bold"
              >
                &times;
              </button>
            </div>
          )}

          <div className="flex items-end gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple={actor === "instructor"}
              className="hidden"
              onChange={(e) => {
                const list = Array.from(e.target.files || []);
                if (list.length > 0) void engine.uploadFiles(list);
                e.currentTarget.value = "";
              }}
            />
            <button
              type="button"
              disabled={engine.uploadingFile}
              onClick={() => fileInputRef.current?.click()}
              className="w-9 h-9 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 flex items-center justify-center text-slate-600 shrink-0 disabled:opacity-50"
              title="사진 · 파일 첨부"
            >
              {engine.uploadingFile ? "⏳" : "📎"}
            </button>

            <textarea
              rows={1}
              value={engine.chatInput}
              onChange={(e) => {
                engine.setChatInput(e.target.value);
                engine.emitTyping();
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Enter" && !e.shiftKey && layout !== "mobile") {
                  e.preventDefault();
                  void engine.sendMessage();
                }
              }}
              placeholder="상담 메시지를 입력하세요..."
              className="flex-1 max-h-28 min-h-[38px] px-3.5 py-2 rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:border-brand text-xs font-medium text-slate-800 outline-none resize-none"
            />

            <button
              type="button"
              disabled={!engine.chatInput.trim() || engine.uploadingFile}
              onClick={() => void engine.sendMessage()}
              className="px-4 h-9 rounded-xl bg-brand hover:bg-brand-hover text-white text-xs font-extrabold shrink-0 disabled:opacity-40"
            >
              전송
            </button>
          </div>
        </div>
      </div>
    );
  };

  if (isCompact) {
    if (actor === "parent") {
      return (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-white">
          {isInsideRoom ? renderCounselingRoomView() : renderParentListView()}
        </div>
      );
    }

    const compactTab: "list" | "new" =
      engine.activeView === "new" ? "new" : "list";
    return (
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-white">
        {isInsideRoom
          ? renderCounselingRoomView()
          : renderInstructorListOrDirectory(compactTab, (next) =>
              engine.setActiveView(next)
            )}
      </div>
    );
  }

  // 데스크톱 2단 스플릿 (/messenger 학부모 상담 탭)
  return (
    <div className="flex-1 flex min-h-0 overflow-hidden bg-white">
      {renderCounselingRoomView()}
      <div className="w-80 sm:w-96 border-l border-slate-200 bg-slate-50 shrink-0 flex flex-col overflow-hidden">
        {renderInstructorListOrDirectory(rightTab, setRightTab)}
      </div>
    </div>
  );
}
