// src/components/messenger/InternalMessengerWorkspaceView.tsx
"use client";

import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import ChatBubbleBody from "@/components/hq/messenger/ChatBubbleBody";
import ChatRoomInviteModal from "@/components/hq/messenger/ChatRoomInviteModal";
import HqDraggableRoomList from "@/components/hq/messenger/HqDraggableRoomList";
import HqMessengerLeftHub from "@/components/hq/messenger/HqMessengerLeftHub";
import HqOrgAccordionTree from "@/components/hq/messenger/HqOrgAccordionTree";
import HqRoomNoticeHistoryModal from "@/components/hq/messenger/HqRoomNoticeHistoryModal";
import HqTeamHubPanel from "@/components/hq/messenger/HqTeamHubPanel";
import {
  extractSystemChatText,
  getChatMessagePreview,
  isSystemChatMessage,
  resolveMessageSenderMeta,
  scrollToChatMessageElement,
  useChatAutoScrollToBottom,
} from "@/lib/hq/chatMessageHelper";
import type { HqMember } from "@/lib/hq/types";
import type {
  InternalMessengerEngine,
  MentionCandidateItem,
} from "@/lib/messenger/useInternalMessengerEngine";

export interface InternalMessengerWorkspaceProps {
  engine: InternalMessengerEngine;
  myInstId: string;
  myName: string;
  myMember?: HqMember | null;
  layout: "desktop" | "drawer" | "mobile";
  /** 본부 전체화면(/hq/messenger) 좌측 통합 허브 표시 여부 */
  showHqLeftHub?: boolean;
  canAccessHqMenu?: (path: string) => boolean;
  /** 드로어·플로팅에서 전체화면 메신저로 이동 버튼 콜백 */
  onExpandToFullPage?: (roomId: string | null, roomName: string) => void;
  /** 모바일 탭에서 대화방 진입 여부 상위 알림 (하단 탭바 숨김 등) */
  onMobileRoomOpenChange?: (isOpen: boolean) => void;
  /** 모바일 대화방 내부 서브 모달/드로어 오픈 여부 상위 알림 (물리 뒤로가기 계층 분리) */
  onMobileSubOverlayChange?: (isOpen: boolean) => void;
}

function formatMsgTime(iso?: string | null): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleTimeString("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDateDivider(iso?: string | null): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleDateString("ko-KR", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
  });
}

function sameCalendarDay(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

export default function InternalMessengerWorkspaceView({
  engine,
  myInstId,
  myName,
  myMember = null,
  layout,
  showHqLeftHub = false,
  canAccessHqMenu = () => true,
  onExpandToFullPage,
  onMobileRoomOpenChange,
  onMobileSubOverlayChange,
}: InternalMessengerWorkspaceProps) {
  const isCompact = layout === "drawer" || layout === "mobile";
  const [leftHubOpen, setLeftHubOpen] = useState(true);
  const [hubDrawerOpen, setHubDrawerOpen] = useState(false);
  const [failedAvatarUrls, setFailedAvatarUrls] = useState<
    Record<string, boolean>
  >({});
  const [rightTab, setRightTab] = useState<"list" | "new">(
    layout === "desktop" && showHqLeftHub ? "new" : "list"
  );

  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const isInsideRoom =
    engine.activeView === "room" && Boolean(engine.activeRoomId);

  // 방이 바뀌거나 팀 허브가 아닌 일반 대화방으로 이동하면 컴팩트 팀 허브 오버레이 자동 닫기
  useEffect(() => {
    setHubDrawerOpen(false);
  }, [engine.activeRoomId, engine.isActiveTeamHub]);

  const hasMobileRoomSubOverlay =
    isInsideRoom &&
    Boolean(hubDrawerOpen || engine.noticeModalOpen || engine.inviteModalOpen);

  useLayoutEffect(() => {
    onMobileRoomOpenChange?.(isInsideRoom);
  }, [isInsideRoom, onMobileRoomOpenChange]);

  useLayoutEffect(() => {
    onMobileSubOverlayChange?.(hasMobileRoomSubOverlay);
  }, [hasMobileRoomSubOverlay, onMobileSubOverlayChange]);

  // 모바일 휴대폰 뒤로가기(PWA/브라우저/APK 공통) 입력 시 대화방 내부 모달 또는 대화방을 닫고 메신저 탭으로 복귀
  const mobileRoomBackRef = useRef({
    isInsideRoom,
    hubDrawerOpen,
    noticeModalOpen: engine.noticeModalOpen,
    inviteModalOpen: engine.inviteModalOpen,
    setNoticeModalOpen: engine.setNoticeModalOpen,
    setInviteModalOpen: engine.setInviteModalOpen,
    setActiveView: engine.setActiveView,
    setActiveRoomId: engine.setActiveRoomId,
  });
  useEffect(() => {
    mobileRoomBackRef.current = {
      isInsideRoom,
      hubDrawerOpen,
      noticeModalOpen: engine.noticeModalOpen,
      inviteModalOpen: engine.inviteModalOpen,
      setNoticeModalOpen: engine.setNoticeModalOpen,
      setInviteModalOpen: engine.setInviteModalOpen,
      setActiveView: engine.setActiveView,
      setActiveRoomId: engine.setActiveRoomId,
    };
  }, [
    isInsideRoom,
    hubDrawerOpen,
    engine.noticeModalOpen,
    engine.inviteModalOpen,
    engine.setNoticeModalOpen,
    engine.setInviteModalOpen,
    engine.setActiveView,
    engine.setActiveRoomId,
  ]);

  useEffect(() => {
    if (layout !== "mobile") return;
    const onMobileBack = () => {
      const cur = mobileRoomBackRef.current;
      if (cur.noticeModalOpen) {
        cur.setNoticeModalOpen(false);
        return;
      }
      if (cur.inviteModalOpen) {
        cur.setInviteModalOpen(false);
        return;
      }
      if (cur.hubDrawerOpen) {
        setHubDrawerOpen(false);
        return;
      }
      if (cur.isInsideRoom) {
        setHubDrawerOpen(false);
        cur.setActiveView("list");
        cur.setActiveRoomId(null);
      }
    };
    window.addEventListener("hq:android-back", onMobileBack);
    return () => {
      window.removeEventListener("hq:android-back", onMobileBack);
    };
  }, [layout]);

  useChatAutoScrollToBottom(
    messagesScrollRef,
    isInsideRoom ? engine.activeRoomId : null,
    engine.messages.length,
    `${engine.typingStaffName || ""}-${hubDrawerOpen}`
  );

  const applyMentionCandidate = (cand: MentionCandidateItem) => {
    const el = textareaRef.current;
    const before = engine.chatInput.slice(0, engine.mentionState.startIdx);
    const afterStart =
      engine.mentionState.startIdx + 1 + engine.mentionState.query.length;
    const after = engine.chatInput.slice(afterStart);
    const inserted = `@${cand.insertName} `;
    const nextValue = `${before}${inserted}${after}`;
    engine.setChatInput(nextValue);
    engine.setMentionState({ open: false, startIdx: -1, query: "", cursor: 0 });
    requestAnimationFrame(() => {
      if (el) {
        const pos = before.length + inserted.length;
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  const handleComposerChange = (val: string, caret: number) => {
    engine.setChatInput(val);
    engine.emitTyping();

    const uptoCaret = val.slice(0, caret);
    const atMatch = /(^|\s)@([^\s@]{0,20})$/.exec(uptoCaret);
    if (atMatch) {
      const startIdx = caret - atMatch[2].length - 1;
      engine.setMentionState({
        open: true,
        startIdx,
        query: atMatch[2],
        cursor: 0,
      });
    } else if (engine.mentionState.open) {
      engine.setMentionState({
        open: false,
        startIdx: -1,
        query: "",
        cursor: 0,
      });
    }
  };

  const handleComposerKeyDown = (
    e: React.KeyboardEvent<HTMLTextAreaElement>
  ) => {
    if (e.nativeEvent.isComposing) return;

    if (engine.mentionState.open && engine.mentionCandidates.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        engine.setMentionState((prev) => ({
          ...prev,
          cursor: (prev.cursor + 1) % engine.mentionCandidates.length,
        }));
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        engine.setMentionState((prev) => ({
          ...prev,
          cursor:
            (prev.cursor - 1 + engine.mentionCandidates.length) %
            engine.mentionCandidates.length,
        }));
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const picked =
          engine.mentionCandidates[engine.mentionState.cursor] ||
          engine.mentionCandidates[0];
        if (picked) applyMentionCandidate(picked);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        engine.setMentionState({
          open: false,
          startIdx: -1,
          query: "",
          cursor: 0,
        });
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey && layout !== "mobile") {
      e.preventDefault();
      void engine.sendMessage();
    }
  };

  const computeMsgUnreadMembersCount = (
    msgCreatedAt: string,
    msgSenderId?: string | null
  ): number => {
    const msgTime = new Date(msgCreatedAt).getTime();
    if (!Number.isFinite(msgTime)) return 0;
    const viewerId = String(myInstId || "");
    const senderId = String(msgSenderId || "");

    // 동일 instructor_id 중복 레코드가 있더라도 가장 최신 last_read_at 기준으로 1회만 집계하며,
    // 현재 화면을 보고 있는 본인(viewerId)과 메시지를 보낸 작성자 본인(senderId)은 미열람 대상에서 제외합니다.
    const latestReadByPeer = new Map<string, number>();
    engine.activeRoomMembers.forEach((m) => {
      const memberId = String(m.instructor_id || "");
      if (!memberId || memberId === viewerId || memberId === senderId) return;
      const lrRaw = m.last_read_at ? new Date(m.last_read_at).getTime() : 0;
      const lr = Number.isFinite(lrRaw) ? lrRaw : 0;
      const prev = latestReadByPeer.get(memberId) ?? 0;
      if (!latestReadByPeer.has(memberId) || lr > prev) {
        latestReadByPeer.set(memberId, lr);
      }
    });

    let count = 0;
    latestReadByPeer.forEach((lr) => {
      if (!lr || lr < msgTime) count += 1;
    });
    return count;
  };

  // 공통 대화방 목록 / 조직도 패널 렌더러
  const renderDirectoryOrRoomList = (activeTab: "list" | "new", onSwitchTab: (t: "list" | "new") => void) => (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-slate-50">
      <div className="shrink-0 grid grid-cols-2 gap-1 p-2 bg-white border-b border-slate-200">
        <button
          type="button"
          onClick={() => onSwitchTab("list")}
          className={`py-2 px-3 rounded-xl text-xs font-extrabold transition-all flex items-center justify-center gap-1.5 ${
            activeTab === "list"
              ? "bg-slate-900 text-white shadow-xs"
              : "text-slate-600 hover:bg-slate-100"
          }`}
        >
          <span>💬 내 대화방</span>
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
            void engine.loadDirectory();
          }}
          className={`py-2 px-3 rounded-xl text-xs font-extrabold transition-all flex items-center justify-center gap-1 ${
            activeTab === "new"
              ? "bg-slate-900 text-white shadow-xs"
              : "text-slate-600 hover:bg-slate-100"
          }`}
        >
          <span>🏢 조직도 · 새 대화</span>
        </button>
      </div>

      {activeTab === "list" ? (
        <div className="flex-1 overflow-y-auto custom-scroll p-2.5">
          <HqDraggableRoomList
            rooms={engine.rooms}
            activeRoomId={engine.activeRoomId}
            teamHubIds={engine.teamHubIds}
            userPrefs={engine.userPrefs}
            onOpenRoom={(roomId, title) => {
              void engine.openRoom(roomId, title);
            }}
            onDeleteRoom={(roomId, e) => void engine.leaveRoom(roomId, e)}
            onTogglePinRoom={(roomId, pinned) =>
              void engine.togglePinRoom(roomId, pinned)
            }
            onSaveSectionOrder={(section, order) =>
              void engine.saveRoomOrder(section, order)
            }
            onStartNewChat={() => {
              onSwitchTab("new");
              void engine.showNewChatView();
            }}
          />
        </div>
      ) : (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
          <div className="p-2.5 bg-white border-b border-slate-200 shrink-0">
            <input
              type="text"
              value={engine.searchKeyword}
              onChange={(e) => engine.setSearchKeyword(e.target.value)}
              placeholder="이름 · 부서 · 지점 검색..."
              className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-800 focus:bg-white focus:border-brand outline-none"
            />
          </div>

          <div className="flex-1 overflow-y-auto custom-scroll p-2.5">
            {engine.isDirLoading && engine.allInstructors.length === 0 ? (
              <div className="py-12 text-center text-xs font-bold text-slate-400">
                조직도를 불러오는 중입니다...
              </div>
            ) : (
              <HqOrgAccordionTree
                variant={isCompact ? "drawer" : "page"}
                instructors={engine.allInstructors}
                hqMembers={engine.hqMembers}
                orgNodes={engine.orgNodes}
                myInstId={myInstId}
                myMember={myMember}
                searchKeyword={engine.searchKeyword}
                selectedInstIds={engine.selectedInstIds}
                onToggleSelect={engine.toggleInstSelection}
                onDirectChat={(inst) => void engine.startDirectWith(inst)}
                preferredTenantName={engine.preferredTenantName || undefined}
                viewerIsItStrategy={engine.viewerIsItStrategy}
              />
            )}
          </div>

          {engine.selectedInstIds.length > 0 && (
            <div className="p-2.5 bg-white border-t border-slate-200 shrink-0 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => engine.setSelectedInstIds([])}
                className="px-3 py-2 rounded-xl border border-slate-200 text-xs font-bold text-slate-600 hover:bg-slate-50"
              >
                선택 해제 ({engine.selectedInstIds.length})
              </button>
              <button
                type="button"
                onClick={() => void engine.startGroupChat()}
                className="flex-1 py-2 px-3 rounded-xl bg-brand hover:bg-brand-hover text-white text-xs font-extrabold shadow-xs"
              >
                {engine.selectedInstIds.length === 1
                  ? "선택한 구성원과 1:1 대화"
                  : `${engine.selectedInstIds.length}명 그룹 대화방 개설`}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );

  // 공통 대화방 내부 뷰 렌더러
  const renderChatRoomView = () => {
    if (!engine.activeRoomId) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-slate-50/70">
          <div className="w-14 h-14 rounded-2xl bg-white border border-slate-200 shadow-2xs flex items-center justify-center text-2xl mb-3">
            💬
          </div>
          <h3 className="text-sm font-extrabold text-slate-800">
            대화방을 선택하거나 조직도에서 새 대화를 시작하세요
          </h3>
          <p className="text-xs text-slate-400 mt-1">
            파일 드래그 업로드 · @멘션 · 답장 · 공지 고정 · 팀 허브를 모두 지원합니다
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
          <div className="absolute inset-2 z-30 rounded-2xl border-2 border-dashed border-brand bg-blue-50/90 backdrop-blur-2xs flex flex-col items-center justify-center pointer-events-none">
            <div className="text-3xl mb-1.5">📎</div>
            <div className="text-sm font-extrabold text-brand">
              여기에 파일을 놓아 바로 전송하세요
            </div>
          </div>
        )}

        {/* 상단 대화방 헤더 */}
        <div className="shrink-0 px-3.5 py-2.5 bg-white border-b border-slate-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {isCompact && (
              <button
                type="button"
                onClick={() => {
                  setHubDrawerOpen(false);
                  engine.setActiveView("list");
                  engine.setActiveRoomId(null);
                }}
                className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-600 font-bold text-xs shrink-0"
                title="대화방 목록으로"
              >
                ←
              </button>
            )}
            {layout === "desktop" &&
              (showHqLeftHub || engine.isActiveTeamHub) && (
                <button
                  type="button"
                  onClick={() => setLeftHubOpen((p) => !p)}
                  className="px-2 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 text-[11px] font-bold text-slate-600 shrink-0"
                  title={
                    engine.isActiveTeamHub
                      ? "좌측 팀 허브 패널 열기/닫기"
                      : "좌측 소통 컨텍스트 허브 열기/닫기"
                  }
                >
                  {leftHubOpen
                    ? engine.isActiveTeamHub
                      ? "◀ 팀 허브"
                      : "◀ 허브"
                    : engine.isActiveTeamHub
                      ? "▶ 팀 허브"
                      : "▶ 허브"}
                </button>
              )}
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                {engine.isActiveTeamHub && (
                  <span className="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 text-[10px] font-extrabold shrink-0">
                    🏛️ 팀 허브
                  </span>
                )}
                <h3 className="text-sm font-extrabold text-slate-900 truncate">
                  {engine.activeRoomName || "대화방"}
                </h3>
                <button
                  type="button"
                  onClick={() => void engine.renameActiveRoom()}
                  className="text-slate-400 hover:text-slate-700 text-xs shrink-0"
                  title="대화방 이름 변경"
                >
                  ✏️
                </button>
                <span className="text-[11px] font-bold text-slate-400 shrink-0">
                  ({engine.activeRoomMembers.length}명)
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => engine.setMsgSearchOpen((p) => !p)}
              className={`px-2 py-1.5 rounded-lg text-xs font-bold transition-colors ${
                engine.msgSearchOpen
                  ? "bg-slate-900 text-white"
                  : "hover:bg-slate-100 text-slate-600"
              }`}
              title="대화 내용 검색"
            >
              🔍
            </button>
            <button
              type="button"
              onClick={() => engine.setNoticeModalOpen(true)}
              className="px-2 py-1.5 rounded-lg hover:bg-slate-100 text-xs font-bold text-slate-600"
              title="방 공지 관리"
            >
              📢
            </button>
            <button
              type="button"
              onClick={() => engine.setInviteModalOpen(true)}
              className="px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-[11px] font-bold text-slate-700"
              title="대화 상대 초대"
            >
              + 초대
            </button>
            {engine.isActiveGroupRoom &&
              engine.canPromoteTeamHub &&
              layout === "desktop" && (
                <button
                  type="button"
                  onClick={() =>
                    void engine.toggleTeamHub(
                      engine.activeRoomId!,
                      !engine.isActiveTeamHub
                    )
                  }
                  className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-bold ${
                    engine.isActiveTeamHub
                      ? "border-indigo-200 bg-indigo-50 text-indigo-700"
                      : "border-slate-200 hover:bg-slate-50 text-slate-600"
                  }`}
                >
                  {engine.isActiveTeamHub ? "허브 해제" : "🏛️ 팀 허브 격상"}
                </button>
              )}
            {isCompact && engine.isActiveTeamHub && (
              <button
                type="button"
                onClick={() => setHubDrawerOpen((p) => !p)}
                className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-extrabold transition-colors ${
                  hubDrawerOpen
                    ? "border-indigo-600 bg-indigo-600 text-white"
                    : "border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700"
                }`}
                title="팀 허브 멤버 · 파일함 · 중요 · 공지 · 멘션 열기"
              >
                🏛️ 팀 허브
              </button>
            )}
          </div>
        </div>

        {/* 상단 고정 공지 배너 */}
        {engine.currentRoomPin && (
          <button
            type="button"
            onClick={() => engine.setNoticeModalOpen(true)}
            className="shrink-0 w-full px-3.5 py-2 bg-amber-50/90 hover:bg-amber-100/80 border-b border-amber-200/80 flex items-center justify-between gap-2 text-left transition-colors"
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-xs shrink-0">📌</span>
              <span className="text-xs font-bold text-amber-900 truncate">
                {engine.currentRoomPin}
              </span>
            </div>
            <span className="text-[10px] font-bold text-amber-700 shrink-0">
              공지 보기 ›
            </span>
          </button>
        )}

        {/* 방 내 메시지 검색 바 */}
        {engine.msgSearchOpen && (
          <div className="shrink-0 px-3.5 py-2 bg-white border-b border-slate-200 flex items-center gap-2">
            <input
              type="text"
              value={engine.msgSearchQuery}
              onChange={(e) => engine.setMsgSearchQuery(e.target.value)}
              placeholder="이 대화방에서 메시지 검색..."
              className="flex-1 px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold outline-none focus:border-brand"
            />
            <span className="text-[11px] font-bold text-slate-500 shrink-0">
              {engine.msgMatchIds.length}건
            </span>
            {engine.msgMatchIds.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  scrollToChatMessageElement(
                    engine.msgMatchIds[engine.msgMatchIds.length - 1]
                  )
                }
                className="px-2 py-1 rounded bg-slate-100 hover:bg-slate-200 text-[11px] font-bold text-slate-700"
              >
                이동
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                engine.setMsgSearchOpen(false);
                engine.setMsgSearchQuery("");
              }}
              className="text-slate-400 hover:text-slate-700 text-sm px-1"
            >
              &times;
            </button>
          </div>
        )}

        {/* 본문 + 우측 내장 팀허브 서랍 */}
        <div className="flex-1 flex min-h-0 relative overflow-hidden">
          <div
            ref={messagesScrollRef}
            className="flex-1 overflow-y-auto custom-scroll p-3.5 space-y-2.5"
          >
            {engine.messages.length === 0 ? (
              <div className="py-16 text-center text-xs font-bold text-slate-400">
                아직 주고받은 메시지가 없습니다. 첫 인사를 남겨보세요!
              </div>
            ) : (
              engine.messages.map((msg, idx) => {
                const prev = idx > 0 ? engine.messages[idx - 1] : null;
                const showDate = !sameCalendarDay(
                  prev?.created_at,
                  msg.created_at
                );

                if (isSystemChatMessage(msg.content)) {
                  return (
                    <React.Fragment key={msg.message_id}>
                      {showDate && (
                        <div className="flex justify-center my-2">
                          <span className="px-3 py-0.5 rounded-full bg-slate-200/80 text-slate-600 text-[10px] font-bold">
                            {formatDateDivider(msg.created_at)}
                          </span>
                        </div>
                      )}
                      <div className="flex justify-center my-1.5">
                        <span className="px-3 py-1 rounded-full bg-slate-100 border border-slate-200 text-slate-500 text-[11px] font-semibold">
                          {extractSystemChatText(msg.content)}
                        </span>
                      </div>
                    </React.Fragment>
                  );
                }

                const isMine = String(msg.sender_id) === String(myInstId);
                const senderMeta = resolveMessageSenderMeta({
                  senderId: msg.sender_id,
                  roomMembers: engine.roomMembers,
                  allInstructors: engine.allInstructors,
                  hqMembers: engine.hqMembers,
                });
                const unreadByPeers = computeMsgUnreadMembersCount(
                  msg.created_at,
                  msg.sender_id
                );
                const isImportant = engine.importantMessageIdSet.has(
                  String(msg.message_id)
                );
                const isSearchHit =
                  engine.msgSearchOpen &&
                  engine.msgMatchIds.includes(String(msg.message_id));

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
                      className={`group flex gap-2 ${
                        isMine ? "justify-end" : "justify-start"
                      } ${
                        isSearchHit
                          ? "ring-2 ring-amber-400 rounded-2xl p-1 bg-amber-50/40"
                          : ""
                      }`}
                    >
                      {!isMine && (
                        <div className="w-8 h-8 rounded-full bg-slate-200 border border-slate-300/70 flex items-center justify-center text-xs font-extrabold text-slate-700 shrink-0 overflow-hidden mt-0.5">
                          {senderMeta.profile_image_url &&
                          !failedAvatarUrls[senderMeta.profile_image_url] ? (
                            <img
                              src={senderMeta.profile_image_url}
                              alt={senderMeta.name}
                              onError={() => {
                                const url = senderMeta.profile_image_url;
                                if (!url) return;
                                setFailedAvatarUrls((prev) => ({
                                  ...prev,
                                  [url]: true,
                                }));
                              }}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <span>{senderMeta.name.slice(0, 1)}</span>
                          )}
                        </div>
                      )}

                      <div
                        className={`max-w-[78%] flex flex-col ${
                          isMine ? "items-end" : "items-start"
                        }`}
                      >
                        {!isMine && (
                          <div className="flex items-center gap-1 mb-0.5 px-0.5">
                            <span className="text-[11px] font-extrabold text-slate-800">
                              {senderMeta.name}
                            </span>
                            {senderMeta.position && (
                              <span className="text-[10px] font-bold text-slate-400">
                                {senderMeta.position}
                              </span>
                            )}
                          </div>
                        )}

                        <div
                          className={`flex items-end gap-1.5 ${
                            isMine ? "flex-row-reverse" : "flex-row"
                          }`}
                        >
                          <div
                            className={`px-3.5 py-2.5 rounded-2xl text-[13px] shadow-2xs ${
                              isMine
                                ? "bg-slate-900 text-white rounded-tr-sm"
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
                            {unreadByPeers > 0 && (
                              <span className="font-extrabold text-amber-500 leading-none mb-0.5">
                                {unreadByPeers}
                              </span>
                            )}
                            <span className="text-slate-400 font-medium whitespace-nowrap">
                              {formatMsgTime(msg.created_at)}
                            </span>
                          </div>
                        </div>

                        {/* 메시지 호버 액션바 */}
                        <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity flex items-center gap-1 mt-1 text-[10px]">
                          <button
                            type="button"
                            onClick={() =>
                              engine.setReplyTarget({
                                id: String(msg.message_id),
                                sender: isMine ? myName : senderMeta.name,
                                text: getChatMessagePreview(msg.content, 80),
                              })
                            }
                            className="px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-600 hover:text-brand font-bold"
                          >
                            답장
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void engine.saveRoomPin(
                                engine.activeRoomId!,
                                msg.content,
                                String(msg.message_id)
                              )
                            }
                            className="px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-600 hover:text-amber-600 font-bold"
                          >
                            공지
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void engine.toggleImportantMessage(
                                engine.activeRoomId!,
                                {
                                  message_id: String(msg.message_id),
                                  content: msg.content,
                                  sender_id: String(msg.sender_id),
                                  sender_name: isMine ? myName : senderMeta.name,
                                  message_created_at: msg.created_at,
                                }
                              )
                            }
                            className={`px-1.5 py-0.5 rounded border font-bold ${
                              isImportant
                                ? "bg-amber-50 border-amber-300 text-amber-700"
                                : "bg-white border-slate-200 text-slate-600 hover:text-amber-600"
                            }`}
                          >
                            {isImportant ? "★ 중요됨" : "☆ 중요"}
                          </button>
                          {isMine && (
                            <button
                              type="button"
                              onClick={() =>
                                void engine.deleteMessage(
                                  engine.activeRoomId!,
                                  String(msg.message_id)
                                )
                              }
                              className="px-1.5 py-0.5 rounded bg-white border border-rose-200 text-rose-500 hover:bg-rose-50 font-bold"
                            >
                              삭제
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </React.Fragment>
                );
              })
            )}

            {engine.typingStaffName && (
              <div className="text-[11px] font-bold text-slate-400 px-2 animate-pulse">
                ✍️ {engine.typingStaffName} 님이 입력 중...
              </div>
            )}
          </div>

          {/* 컴팩트(미니/모바일) 전용 팀 허브 오버레이 — 팀 허브 격상 방에서만 동작 */}
          {isCompact && engine.isActiveTeamHub && hubDrawerOpen && (
            <div className="absolute inset-0 z-20 bg-white flex flex-col overflow-hidden">
              <HqTeamHubPanel
                activeRoomId={engine.activeRoomId}
                activeRoomName={engine.activeRoomName}
                messages={engine.messages}
                participants={engine.teamHubParticipants}
                myInstId={myInstId}
                myName={myName}
                pinnedText={engine.currentRoomPin}
                noticeHistory={engine.currentNoticeHistory}
                importantItems={engine.currentImportantItems}
                activeTab={engine.teamHubTab}
                onChangeTab={engine.setTeamHubTab}
                onSavePinnedText={(t, srcId) =>
                  void engine.saveRoomPin(engine.activeRoomId!, t, srcId)
                }
                onDeleteNoticeHistory={(nid) =>
                  void engine.deleteNoticeHistory(engine.activeRoomId!, nid)
                }
                onToggleImportant={(item) =>
                  void engine.toggleImportantMessage(engine.activeRoomId!, item)
                }
                onQuickStartDirect={(inst) => {
                  setHubDrawerOpen(false);
                  void engine.startDirectWith(inst);
                }}
                embedded
                onCloseDrawer={() => setHubDrawerOpen(false)}
                onJumpToMessage={(mid) => {
                  setHubDrawerOpen(false);
                  setTimeout(() => scrollToChatMessageElement(mid), 60);
                }}
                onInviteMembers={() => engine.setInviteModalOpen(true)}
              />
            </div>
          )}
        </div>

        {/* 입력창 (@멘션 팝오버 + 답장 프리뷰 + 파일첨부 + 텍스트) */}
        <div className="shrink-0 bg-white border-t border-slate-200 p-2.5 relative">
          {engine.mentionState.open && engine.mentionCandidates.length > 0 && (
            <div className="absolute left-3 right-3 bottom-full mb-1.5 bg-white rounded-2xl border border-slate-200 shadow-xl overflow-hidden z-30 max-h-56 overflow-y-auto">
              {engine.mentionCandidates.map((cand, idx) => (
                <button
                  key={cand.key}
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => applyMentionCandidate(cand)}
                  className={`w-full px-3 py-2 flex items-center justify-between text-left text-xs transition-colors ${
                    idx === engine.mentionState.cursor
                      ? "bg-blue-50 text-brand font-extrabold"
                      : "hover:bg-slate-50 text-slate-800 font-bold"
                  }`}
                >
                  <span>{cand.displayLabel}</span>
                  <span className="text-[11px] text-slate-400 font-medium">
                    {cand.subLabel}
                  </span>
                </button>
              ))}
            </div>
          )}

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
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  engine.setReplyTarget(null);
                  textareaRef.current?.focus({ preventScroll: true });
                }}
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
              multiple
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
              title="파일 · 사진 첨부"
            >
              {engine.uploadingFile ? "⏳" : "📎"}
            </button>

            <textarea
              ref={textareaRef}
              rows={1}
              value={engine.chatInput}
              onChange={(e) =>
                handleComposerChange(
                  e.target.value,
                  e.target.selectionStart || e.target.value.length
                )
              }
              onKeyDown={handleComposerKeyDown}
              placeholder="메시지 입력 (@로 멤버 멘션, 파일 드래그 가능)"
              className="flex-1 max-h-28 min-h-[38px] px-3.5 py-2 rounded-xl border border-slate-200 bg-slate-50 focus:bg-white focus:border-brand text-xs font-medium text-slate-800 outline-none resize-none"
            />

            <button
              type="button"
              tabIndex={-1}
              aria-disabled={!engine.chatInput.trim() || engine.uploadingFile}
              onMouseDown={(e) => {
                // 모바일 가상 키보드가 포커스 이동으로 내려가지 않도록 포커스 탈취 차단
                e.preventDefault();
              }}
              onClick={() => {
                if (!engine.chatInput.trim() || engine.uploadingFile) {
                  textareaRef.current?.focus({ preventScroll: true });
                  return;
                }
                void engine.sendMessage();
                if (textareaRef.current) {
                  textareaRef.current.value = "";
                  textareaRef.current.focus({ preventScroll: true });
                }
                requestAnimationFrame(() => {
                  textareaRef.current?.focus({ preventScroll: true });
                });
              }}
              className={`px-4 h-9 rounded-xl bg-brand hover:bg-brand-hover text-white text-xs font-extrabold shrink-0 transition-colors ${
                !engine.chatInput.trim() || engine.uploadingFile
                  ? "opacity-40 cursor-not-allowed"
                  : ""
              }`}
            >
              전송
            </button>
          </div>
        </div>

        {/* 모달들 (방 공지 히스토리 & 대화 상대 초대) */}
        <HqRoomNoticeHistoryModal
          isOpen={engine.noticeModalOpen}
          roomName={engine.activeRoomName}
          currentPin={engine.currentRoomPin}
          history={engine.currentNoticeHistory}
          onClose={() => engine.setNoticeModalOpen(false)}
          onSavePin={(text, srcId) =>
            void engine.saveRoomPin(engine.activeRoomId!, text, srcId)
          }
          onDeleteHistory={(nid) =>
            void engine.deleteNoticeHistory(engine.activeRoomId!, nid)
          }
        />

        <ChatRoomInviteModal
          isOpen={engine.inviteModalOpen}
          onClose={() => engine.setInviteModalOpen(false)}
          roomId={engine.activeRoomId}
          roomName={engine.activeRoomName}
          isGroupRoom={engine.isActiveGroupRoom}
          existingMemberIds={engine.activeRoomMembers.map((m) =>
            String(m.instructor_id)
          )}
          myInstId={myInstId}
          myMember={myMember}
          hqMembers={engine.hqMembers}
          orgNodes={engine.orgNodes}
          allInstructors={engine.allInstructors}
          viewerIsItStrategy={engine.viewerIsItStrategy}
          preferredTenantName={engine.preferredTenantName || undefined}
          defaultNewGroupTitle={engine.defaultInviteGroupTitle}
          onInvited={(res) => void engine.handleMembersInvited(res)}
        />
      </div>
    );
  };

  // 컴팩트 모드 (드로어 / 플로팅 / 모바일)
  if (isCompact) {
    const compactTab: "list" | "new" =
      engine.activeView === "new" ? "new" : "list";
    return (
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-white">
        {isInsideRoom
          ? renderChatRoomView()
          : renderDirectoryOrRoomList(compactTab, (next) =>
              engine.setActiveView(next)
            )}
      </div>
    );
  }

  // 데스크톱 2~3단 스플릿 워크스페이스 (/hq/messenger & /messenger)
  // - 본부(/hq/messenger): 좌측 소통 컨텍스트 허브 (팀 허브 방에서는 자동으로 팀 허브 6탭 전환) — 자체 w-[356px] xl:w-[372px] 사용
  // - 학원(/messenger): 팀 허브(isActiveTeamHub) 방일 때만 좌측에 팀 허브 패널 배치 (일반 방은 심플 2단)
  return (
    <div className="flex-1 flex min-w-0 min-h-0 overflow-hidden bg-white">
      {showHqLeftHub && leftHubOpen && (
        <HqMessengerLeftHub
          activeRoomId={engine.activeRoomId}
          activeRoomName={engine.activeRoomName}
          roomType={engine.activeRoomObj?.internal_chat_room?.room_type}
          roomMembers={engine.activeRoomMembers}
          messages={engine.messages}
          allInstructors={engine.allInstructors}
          myInstId={myInstId}
          myMember={myMember}
          hqMembers={engine.hqMembers}
          orgNodes={engine.orgNodes}
          canAccessMenu={canAccessHqMenu}
          pinnedText={engine.currentRoomPin}
          onSavePinnedText={(text, srcId) => {
            if (engine.activeRoomId) {
              void engine.saveRoomPin(engine.activeRoomId, text, srcId);
            }
          }}
          msgSearchOpen={engine.msgSearchOpen}
          msgSearchQuery={engine.msgSearchQuery}
          msgMatchCount={engine.msgMatchIds.length}
          onToggleMsgSearch={() => engine.setMsgSearchOpen((p) => !p)}
          onChangeMsgSearch={engine.setMsgSearchQuery}
          onQuickStartDirect={(inst) => void engine.startDirectWith(inst)}
          isTeamHub={engine.isActiveTeamHub}
          teamHubTab={engine.teamHubTab}
          onChangeTeamHubTab={engine.setTeamHubTab}
          noticeHistory={engine.currentNoticeHistory}
          onDeleteNoticeHistory={(nid) => {
            if (engine.activeRoomId) {
              void engine.deleteNoticeHistory(engine.activeRoomId, nid);
            }
          }}
          importantItems={engine.currentImportantItems}
          onToggleImportant={(item) => {
            if (engine.activeRoomId) {
              void engine.toggleImportantMessage(engine.activeRoomId, item);
            }
          }}
          onOpenNoticeHistoryModal={() => engine.setNoticeModalOpen(true)}
          onInviteMembers={() => engine.setInviteModalOpen(true)}
        />
      )}

      {!showHqLeftHub &&
        engine.isActiveTeamHub &&
        Boolean(engine.activeRoomId) &&
        leftHubOpen && (
          <HqTeamHubPanel
            activeRoomId={engine.activeRoomId!}
            activeRoomName={engine.activeRoomName}
            messages={engine.messages}
            participants={engine.teamHubParticipants}
            myInstId={myInstId}
            myName={myName}
            pinnedText={engine.currentRoomPin}
            noticeHistory={engine.currentNoticeHistory}
            importantItems={engine.currentImportantItems}
            activeTab={engine.teamHubTab}
            onChangeTab={engine.setTeamHubTab}
            onSavePinnedText={(t, srcId) =>
              void engine.saveRoomPin(engine.activeRoomId!, t, srcId)
            }
            onDeleteNoticeHistory={(nid) =>
              void engine.deleteNoticeHistory(engine.activeRoomId!, nid)
            }
            onToggleImportant={(item) =>
              void engine.toggleImportantMessage(engine.activeRoomId!, item)
            }
            onQuickStartDirect={(inst) => void engine.startDirectWith(inst)}
            onCloseDrawer={() => setLeftHubOpen(false)}
            onJumpToMessage={(mid) => {
              setTimeout(() => scrollToChatMessageElement(mid), 60);
            }}
            onInviteMembers={() => engine.setInviteModalOpen(true)}
          />
        )}

      {renderChatRoomView()}

      <div className="w-80 xl:w-[340px] border-l border-slate-200 bg-slate-50 shrink-0 flex flex-col overflow-hidden">
        {renderDirectoryOrRoomList(rightTab, setRightTab)}
      </div>
    </div>
  );
}
