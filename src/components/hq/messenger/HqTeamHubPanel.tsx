// src/components/hq/messenger/HqTeamHubPanel.tsx
"use client";

import React, { useMemo, useState } from "react";
import {
  ChatDocumentViewerModal,
  ChatImageLightbox,
} from "@/components/hq/messenger/ChatBubbleBody";
import {
  formatChatFileSize,
  getChatMessagePreview,
  getFileExtensionEmoji,
  parseChatMessageContent,
  scrollToChatMessageElement,
  triggerChatAttachmentDownload,
  type ChatAttachmentMeta,
} from "@/lib/hq/chatMessageHelper";
import {
  extractMentionTokens,
  isMentioningMe,
  type HqChatImportantItem,
  type HqChatNoticeHistoryItem,
} from "@/lib/hq/messengerHubTypes";

export type TeamHubTabKey =
  | "FILES"
  | "IMPORTANT"
  | "NOTICES"
  | "MENTIONS"
  | "MEMBERS"
  | "SEARCH";

export interface TeamHubParticipantInfo {
  id: string;
  isMe: boolean;
  name: string;
  pos: string;
  dept: string;
  orgPath: string;
  avatar: string | null;
  status: {
    label: string;
    cls: string;
    dot: string;
    detail: string;
  };
  rawInst?: any;
}

interface Props {
  activeRoomId: string;
  activeRoomName: string;
  messages: any[];
  participants: TeamHubParticipantInfo[];
  myInstId: string;
  myName: string;
  pinnedText: string;
  noticeHistory: HqChatNoticeHistoryItem[];
  importantItems: HqChatImportantItem[];
  activeTab: TeamHubTabKey;
  onChangeTab: (tab: TeamHubTabKey) => void;
  onSavePinnedText: (text: string, sourceMessageId?: string) => void;
  onDeleteNoticeHistory: (noticeId: string) => void;
  onToggleImportant: (item: {
    message_id: string;
    content: string;
    sender_id: string;
    sender_name: string;
    message_created_at: string;
  }) => void;
  onRefreshContext?: () => void;
  onQuickStartDirect?: (inst: any) => void;
  /** 팝업(FloatingChat) 내부 서랍 모드로 렌더링할 때 사용 */
  embedded?: boolean;
  onCloseDrawer?: () => void;
  onJumpToMessage?: (messageId: string) => void;
  /** 현재 대화방에 새 멤버 초대 모달 열기 */
  onInviteMembers?: () => void;
}

const URL_REGEX = /https?:\/\/[^\s<>"')]+/i;

function formatFullKoreanDateTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hr24 = d.getHours();
  const ampm = hr24 < 12 ? "오전" : "오후";
  const hr12 = String(hr24 % 12 === 0 ? 12 : hr24 % 12).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${y}.${m}.${day} ${ampm} ${hr12}:${min}`;
}

function getFileTypeBadge(fileName: string): {
  label: string;
  bgCls: string;
  textCls: string;
  category: "DOC" | "OTHER";
} {
  const ext = (fileName.split(".").pop() || "").toLowerCase();
  if (ext === "pdf") {
    return {
      label: "PDF",
      bgCls: "bg-rose-600",
      textCls: "text-white",
      category: "DOC",
    };
  }
  if (ext === "hwp" || ext === "hwpx") {
    return {
      label: "한",
      bgCls: "bg-sky-500",
      textCls: "text-white",
      category: "DOC",
    };
  }
  if (ext === "xls" || ext === "xlsx" || ext === "csv") {
    return {
      label: "XLS",
      bgCls: "bg-emerald-600",
      textCls: "text-white",
      category: "DOC",
    };
  }
  if (ext === "ppt" || ext === "pptx" || ext === "key") {
    return {
      label: "PPT",
      bgCls: "bg-orange-500",
      textCls: "text-white",
      category: "DOC",
    };
  }
  if (ext === "doc" || ext === "docx") {
    return {
      label: "DOC",
      bgCls: "bg-blue-600",
      textCls: "text-white",
      category: "DOC",
    };
  }
  if (ext === "txt" || ext === "md") {
    return {
      label: "TXT",
      bgCls: "bg-slate-600",
      textCls: "text-white",
      category: "DOC",
    };
  }
  return {
    label: ext ? ext.slice(0, 4).toUpperCase() : "FILE",
    bgCls: "bg-slate-500",
    textCls: "text-white",
    category: "OTHER",
  };
}

function highlightMentions(text: string) {
  return text.split(/(@[가-힣a-zA-Z0-9_]+)/g).map((seg, i) =>
    seg.startsWith("@") && seg.length > 1 ? (
      <span
        key={i}
        className="inline-block px-1 rounded bg-blue-50 text-brand font-extrabold"
      >
        {seg}
      </span>
    ) : (
      <React.Fragment key={i}>{seg}</React.Fragment>
    )
  );
}

export default function HqTeamHubPanel({
  activeRoomName,
  messages,
  participants,
  myName,
  pinnedText,
  noticeHistory,
  importantItems,
  activeTab,
  onChangeTab,
  onSavePinnedText,
  onDeleteNoticeHistory,
  onToggleImportant,
  onRefreshContext,
  onQuickStartDirect,
  embedded = false,
  onCloseDrawer,
  onJumpToMessage,
  onInviteMembers,
}: Props) {
  const jumpToMsg = (messageId: string) => {
    if (onJumpToMessage) {
      onJumpToMessage(messageId);
    } else {
      scrollToChatMessageElement(messageId);
    }
  };
  // 필터 상태
  const [fileMemberFilter, setFileMemberFilter] = useState("ALL");
  const [fileTypeFilter, setFileTypeFilter] = useState<
    "ALL" | "IMAGE" | "DOC" | "OTHER"
  >("ALL");

  const [impMemberFilter, setImpMemberFilter] = useState("ALL");
  const [impTypeFilter, setImpTypeFilter] = useState<
    "ALL" | "TEXT" | "LINK" | "FILE"
  >("ALL");

  const [mentionScope, setMentionScope] = useState<"ALL" | "ME">("ALL");

  const [searchQuery, setSearchQuery] = useState("");
  const [searchMemberFilter, setSearchMemberFilter] = useState("ALL");
  const [searchTypeFilter, setSearchTypeFilter] = useState<
    "ALL" | "FILE" | "LINK" | "IMPORTANT" | "MENTION"
  >("ALL");

  // 공지 작성 폼
  const [newNoticeOpen, setNewNoticeOpen] = useState(false);
  const [newNoticeDraft, setNewNoticeDraft] = useState("");

  // 파일 미리보기 모달
  const [previewImage, setPreviewImage] = useState<ChatAttachmentMeta | null>(
    null
  );
  const [previewDoc, setPreviewDoc] = useState<ChatAttachmentMeta | null>(null);

  const participantById = useMemo(() => {
    const map = new Map<string, TeamHubParticipantInfo>();
    participants.forEach((p) => map.set(p.id, p));
    return map;
  }, [participants]);

  const resolveSenderName = (senderId: string, fallback = "구성원") =>
    participantById.get(String(senderId))?.name || fallback;

  // 1) 파일함 데이터 (최신순 세로 리스트)
  const fileEntries = useMemo(() => {
    const out: {
      messageId: string;
      senderId: string;
      senderName: string;
      createdAt: string;
      attachment: ChatAttachmentMeta;
      category: "IMAGE" | "DOC" | "OTHER";
    }[] = [];

    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      const parsed = parseChatMessageContent(String(msg?.content || ""));
      if (!parsed.attachment) continue;
      const att = parsed.attachment;
      const cat: "IMAGE" | "DOC" | "OTHER" =
        att.kind === "image"
          ? "IMAGE"
          : getFileTypeBadge(att.name).category;
      out.push({
        messageId: String(msg.message_id),
        senderId: String(msg.sender_id),
        senderName: resolveSenderName(String(msg.sender_id)),
        createdAt: String(msg.created_at || ""),
        attachment: att,
        category: cat,
      });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, participantById]);

  const filteredFiles = useMemo(() => {
    return fileEntries.filter((item) => {
      if (fileMemberFilter !== "ALL" && item.senderName !== fileMemberFilter) {
        return false;
      }
      if (fileTypeFilter !== "ALL" && item.category !== fileTypeFilter) {
        return false;
      }
      return true;
    });
  }, [fileEntries, fileMemberFilter, fileTypeFilter]);

  // 2) 중요 설정 필터
  const importantMsgIdSet = useMemo(
    () => new Set(importantItems.map((x) => x.message_id)),
    [importantItems]
  );

  const filteredImportant = useMemo(() => {
    return importantItems.filter((item) => {
      if (impMemberFilter !== "ALL" && item.sender_name !== impMemberFilter) {
        return false;
      }
      if (impTypeFilter !== "ALL") {
        const parsed = parseChatMessageContent(item.content);
        const hasFile = Boolean(parsed.attachment);
        const hasLink = URL_REGEX.test(parsed.text);
        if (impTypeFilter === "FILE" && !hasFile) return false;
        if (impTypeFilter === "LINK" && !hasLink) return false;
        if (impTypeFilter === "TEXT" && (hasFile || hasLink)) return false;
      }
      return true;
    });
  }, [importantItems, impMemberFilter, impTypeFilter]);

  // 3) @멘션 목록 (최신순)
  const mentionEntries = useMemo(() => {
    const out: {
      messageId: string;
      senderId: string;
      senderName: string;
      createdAt: string;
      text: string;
      tokens: string[];
      mentionsMe: boolean;
    }[] = [];

    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      const parsed = parseChatMessageContent(String(msg?.content || ""));
      const tokens = extractMentionTokens(parsed.text);
      if (tokens.length === 0) continue;
      out.push({
        messageId: String(msg.message_id),
        senderId: String(msg.sender_id),
        senderName: resolveSenderName(String(msg.sender_id)),
        createdAt: String(msg.created_at || ""),
        text: parsed.text,
        tokens,
        mentionsMe: isMentioningMe(parsed.text, myName),
      });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, participantById, myName]);

  const filteredMentions = useMemo(() => {
    if (mentionScope === "ME") {
      return mentionEntries.filter((x) => x.mentionsMe);
    }
    return mentionEntries;
  }, [mentionEntries, mentionScope]);

  // 4) 통합 검색
  const searchResults = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const hasFilter =
      Boolean(q) ||
      searchMemberFilter !== "ALL" ||
      searchTypeFilter !== "ALL";
    if (!hasFilter) return [];

    const out: {
      messageId: string;
      senderName: string;
      createdAt: string;
      preview: string;
      hasFile: boolean;
      isImportant: boolean;
      hasMention: boolean;
    }[] = [];

    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      const mId = String(msg.message_id);
      const rawContent = String(msg.content || "");
      const parsed = parseChatMessageContent(rawContent);
      const senderName = resolveSenderName(String(msg.sender_id));
      const hasFile = Boolean(parsed.attachment);
      const hasLink = URL_REGEX.test(parsed.text);
      const isImp = importantMsgIdSet.has(mId);
      const hasMention = extractMentionTokens(parsed.text).length > 0;

      if (searchMemberFilter !== "ALL" && senderName !== searchMemberFilter) {
        continue;
      }
      if (searchTypeFilter === "FILE" && !hasFile) continue;
      if (searchTypeFilter === "LINK" && !hasLink) continue;
      if (searchTypeFilter === "IMPORTANT" && !isImp) continue;
      if (searchTypeFilter === "MENTION" && !hasMention) continue;

      const searchable = `${parsed.text} ${parsed.attachment?.name || ""} ${senderName}`.toLowerCase();
      if (q && !searchable.includes(q)) continue;

      out.push({
        messageId: mId,
        senderName,
        createdAt: String(msg.created_at || ""),
        preview: getChatMessagePreview(rawContent, 140),
        hasFile,
        isImportant: isImp,
        hasMention,
      });
      if (out.length >= 100) break;
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    messages,
    searchQuery,
    searchMemberFilter,
    searchTypeFilter,
    importantMsgIdSet,
    participantById,
  ]);

  // 멤버 드롭다운 옵션
  const memberFilterNames = useMemo(() => {
    const set = new Set<string>();
    participants.forEach((p) => {
      if (p.name) set.add(p.name);
    });
    importantItems.forEach((i) => {
      if (i.sender_name) set.add(i.sender_name);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, "ko"));
  }, [participants, importantItems]);

  const myMentionCount = useMemo(
    () => mentionEntries.filter((x) => x.mentionsMe).length,
    [mentionEntries]
  );

  const tabs: {
    key: TeamHubTabKey;
    icon: string;
    label: string;
    badge?: number;
  }[] = [
    { key: "MEMBERS", icon: "👥", label: "멤버", badge: participants.length },
    { key: "FILES", icon: "📎", label: "파일함", badge: fileEntries.length },
    { key: "IMPORTANT", icon: "🚩", label: "중요", badge: importantItems.length },
    { key: "NOTICES", icon: "📌", label: "공지", badge: noticeHistory.length },
    { key: "MENTIONS", icon: "@", label: "멘션", badge: mentionEntries.length },
    { key: "SEARCH", icon: "🔍", label: "검색" },
  ];

  return (
    <>
      <aside
        className={
          embedded
            ? "flex w-full h-full bg-white flex-col overflow-hidden select-none"
            : "hidden lg:flex w-[360px] xl:w-[380px] shrink-0 bg-white border-r border-slate-200 flex-col h-full overflow-hidden select-none"
        }
      >
        {/* 상단 팀 허브 헤더 */}
        <div className="px-4 py-3 bg-gradient-to-r from-indigo-950 via-slate-900 to-slate-800 text-white flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="px-1.5 py-0.5 rounded bg-indigo-400/25 border border-indigo-300/30 text-[10px] font-extrabold text-indigo-200 shrink-0">
                🏛️ 팀 허브
              </span>
              <h2 className="text-[13px] font-extrabold truncate">
                {activeRoomName}
              </h2>
            </div>
            <p className="text-[10.5px] text-slate-300 mt-0.5 truncate">
              멤버 · 파일함 · 중요 모아보기 · 공지 · @멘션
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {onRefreshContext && (
              <button
                type="button"
                onClick={onRefreshContext}
                title="팀 허브 현황 새로고침"
                className="w-7 h-7 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs flex items-center justify-center shrink-0 transition-colors"
              >
                🔄
              </button>
            )}
            {onCloseDrawer && (
              <button
                type="button"
                onClick={onCloseDrawer}
                title="팀 허브 닫기"
                className="w-7 h-7 rounded-lg bg-white/15 hover:bg-white/25 text-white text-xs font-extrabold flex items-center justify-center shrink-0 transition-colors"
              >
                ✕
              </button>
            )}
          </div>
        </div>

        {/* 네이트온 팀룸 스타일 6종 아이콘 탭 바 */}
        <div className="grid grid-cols-6 border-b border-slate-200 bg-slate-50/70 px-1.5 py-1.5 gap-0.5 shrink-0">
          {tabs.map((t) => {
            const active = activeTab === t.key;
            return (
              <button
                key={t.key}
                type="button"
                onClick={() => onChangeTab(t.key)}
                title={t.label}
                className={`relative min-w-0 flex flex-col items-center justify-center py-1.5 px-0.5 rounded-xl transition-all ${
                  active
                    ? "bg-blue-50 text-brand border border-blue-200 shadow-2xs"
                    : "text-slate-500 hover:bg-white hover:text-slate-800 border border-transparent"
                }`}
              >
                <span className="text-[15px] leading-none font-extrabold">
                  {t.icon}
                </span>
                <span className="text-[10px] font-extrabold mt-1 leading-none whitespace-nowrap">
                  {t.label}
                </span>
                {typeof t.badge === "number" && t.badge > 0 && (
                  <span
                    className={`absolute top-0.5 right-0.5 min-w-[15px] h-[15px] px-1 rounded-full text-[9px] font-extrabold flex items-center justify-center ${
                      t.key === "IMPORTANT"
                        ? "bg-rose-500 text-white"
                        : active
                          ? "bg-brand text-white"
                          : "bg-slate-200 text-slate-600"
                    }`}
                  >
                    {t.badge > 99 ? "99+" : t.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* ================================================================= */}
        {/* TAB 1: 📎 파일함 (세로 정렬 카드 + 미리보기)                       */}
        {/* ================================================================= */}
        {activeTab === "FILES" && (
          <div className="flex-1 flex flex-col min-h-0">
            <div className="px-3.5 py-2.5 border-b border-slate-100 grid grid-cols-2 gap-2 shrink-0 bg-white">
              <select
                value={fileMemberFilter}
                onChange={(e) => setFileMemberFilter(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-[11.5px] font-bold text-slate-700 focus:outline-none focus:border-brand"
              >
                <option value="ALL">멤버 전체</option>
                {memberFilterNames.map((nm) => (
                  <option key={nm} value={nm}>
                    {nm}
                  </option>
                ))}
              </select>
              <select
                value={fileTypeFilter}
                onChange={(e) =>
                  setFileTypeFilter(
                    e.target.value as "ALL" | "IMAGE" | "DOC" | "OTHER"
                  )
                }
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-[11.5px] font-bold text-slate-700 focus:outline-none focus:border-brand"
              >
                <option value="ALL">콘텐츠 전체 ({fileEntries.length})</option>
                <option value="IMAGE">이미지</option>
                <option value="DOC">문서 · PDF · 한글</option>
                <option value="OTHER">기타 파일</option>
              </select>
            </div>

            <div className="flex-1 overflow-y-auto custom-scroll p-3.5 space-y-3.5 bg-slate-50/40">
              {filteredFiles.length === 0 ? (
                <div className="py-16 text-center text-xs text-slate-400 font-semibold">
                  등록된 파일이 없습니다.
                </div>
              ) : (
                filteredFiles.map((item) => {
                  const badge = getFileTypeBadge(item.attachment.name);
                  const isImg = item.attachment.kind === "image";
                  return (
                    <div
                      key={`${item.messageId}-${item.attachment.url}`}
                      className="rounded-2xl bg-white border border-slate-200/90 overflow-hidden shadow-2xs hover:border-slate-300 transition-colors"
                    >
                      {/* 미리보기 영역 */}
                      <div
                        onClick={() => {
                          if (isImg) setPreviewImage(item.attachment);
                          else setPreviewDoc(item.attachment);
                        }}
                        className="h-32 bg-slate-100/80 border-b border-slate-100 flex items-center justify-center overflow-hidden cursor-pointer relative group"
                      >
                        {isImg ? (
                          <img
                            src={item.attachment.url}
                            alt={item.attachment.name}
                            className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform"
                          />
                        ) : (
                          <div className="flex flex-col items-center gap-1.5">
                            <span
                              className={`w-11 h-11 rounded-xl ${badge.bgCls} ${badge.textCls} flex items-center justify-center text-sm font-black shadow-xs`}
                            >
                              {badge.label}
                            </span>
                            <span className="text-[10.5px] font-bold text-slate-400">
                              클릭하여 미리보기
                            </span>
                          </div>
                        )}
                      </div>

                      {/* 메타 정보 (업로드 구성원 이름 · 날짜시간 · 파일명) */}
                      <div className="p-3 space-y-1.5">
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="font-extrabold text-slate-800 truncate">
                            {item.senderName}
                          </span>
                          <span className="text-slate-400 font-medium tabular-nums shrink-0">
                            {formatFullKoreanDateTime(item.createdAt)}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            if (isImg) setPreviewImage(item.attachment);
                            else setPreviewDoc(item.attachment);
                          }}
                          className="w-full text-left text-xs font-bold text-slate-700 hover:text-brand truncate block"
                          title={item.attachment.name}
                        >
                          {getFileExtensionEmoji(item.attachment.name)}{" "}
                          {item.attachment.name}
                        </button>
                        <div className="pt-1 flex items-center justify-between gap-2 border-t border-slate-100 text-[11px]">
                          <span className="text-slate-400 font-semibold">
                            {formatChatFileSize(item.attachment.size) || "파일"}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                jumpToMsg(item.messageId)
                              }
                              className="px-2 py-0.5 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold"
                            >
                              대화 이동
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void triggerChatAttachmentDownload(
                                  item.attachment.url,
                                  item.attachment.name
                                )
                              }
                              className="px-2 py-0.5 rounded-md bg-blue-50 hover:bg-blue-100 text-brand font-bold"
                            >
                              ⬇ 저장
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* ================================================================= */}
        {/* TAB 2: 🚩 중요 설정 리스트 (방 참여자 공용 · 복수 선택)            */}
        {/* ================================================================= */}
        {activeTab === "IMPORTANT" && (
          <div className="flex-1 flex flex-col min-h-0">
            <div className="px-3.5 py-2.5 border-b border-slate-100 grid grid-cols-2 gap-2 shrink-0 bg-white">
              <select
                value={impMemberFilter}
                onChange={(e) => setImpMemberFilter(e.target.value)}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-[11.5px] font-bold text-slate-700 focus:outline-none focus:border-brand"
              >
                <option value="ALL">멤버 전체</option>
                {memberFilterNames.map((nm) => (
                  <option key={nm} value={nm}>
                    {nm}
                  </option>
                ))}
              </select>
              <select
                value={impTypeFilter}
                onChange={(e) =>
                  setImpTypeFilter(
                    e.target.value as "ALL" | "TEXT" | "LINK" | "FILE"
                  )
                }
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-[11.5px] font-bold text-slate-700 focus:outline-none focus:border-brand"
              >
                <option value="ALL">
                  콘텐츠 전체 ({importantItems.length})
                </option>
                <option value="TEXT">텍스트</option>
                <option value="LINK">링크 포함</option>
                <option value="FILE">파일 · 이미지</option>
              </select>
            </div>

            <div className="flex-1 overflow-y-auto custom-scroll divide-y divide-slate-100 bg-white">
              {filteredImportant.length === 0 ? (
                <div className="py-16 px-6 text-center space-y-2">
                  <div className="text-2xl">🚩</div>
                  <div className="text-xs font-bold text-slate-500">
                    등록된 중요 내용이 없습니다.
                  </div>
                  <p className="text-[11px] text-slate-400 leading-relaxed">
                    대화 메시지에 마우스를 올려 <b>🚩 중요</b>를 누르면 방 참여자
                    모두가 볼 수 있게 여러 건을 모아둘 수 있습니다.
                  </p>
                </div>
              ) : (
                filteredImportant.map((item) => {
                  const preview = getChatMessagePreview(item.content, 200);
                  return (
                    <div
                      key={item.message_id}
                      onClick={() => jumpToMsg(item.message_id)}
                      className="px-4 py-3.5 hover:bg-rose-50/30 cursor-pointer transition-colors space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0 text-[11px]">
                          <span className="font-extrabold text-slate-900 truncate">
                            {item.sender_name}
                          </span>
                          <span className="text-slate-400 font-medium tabular-nums shrink-0">
                            {formatFullKoreanDateTime(item.message_created_at)}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleImportant({
                              message_id: item.message_id,
                              content: item.content,
                              sender_id: item.sender_id,
                              sender_name: item.sender_name,
                              message_created_at: item.message_created_at,
                            });
                          }}
                          title="중요 설정 해제"
                          className="text-rose-500 hover:text-slate-400 text-sm shrink-0 px-1"
                        >
                          🚩
                        </button>
                      </div>
                      <p className="text-xs text-slate-700 font-medium leading-relaxed whitespace-pre-wrap break-words line-clamp-4">
                        {preview || "(내용 없음)"}
                      </p>
                      <div className="flex items-center justify-between text-[10.5px] text-slate-400 pt-0.5">
                        <span>지정: {item.flagged_by_name}</span>
                        <span className="font-bold text-brand">
                          원본 이동 →
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* ================================================================= */}
        {/* TAB 3: 📌 공지 히스토리 (현재 공지 + 이전 공지 전체)                */}
        {/* ================================================================= */}
        {activeTab === "NOTICES" && (
          <div className="flex-1 flex flex-col min-h-0">
            <div className="px-3.5 py-2.5 border-b border-slate-100 flex items-center justify-between gap-2 bg-white shrink-0">
              <span className="text-xs font-extrabold text-slate-800">
                공지 이력 ({noticeHistory.length}건)
              </span>
              <button
                type="button"
                onClick={() => {
                  setNewNoticeDraft("");
                  setNewNoticeOpen((v) => !v);
                }}
                className="px-2.5 py-1 rounded-lg bg-brand hover:bg-brand-hover text-white text-[11px] font-extrabold"
              >
                {newNoticeOpen ? "닫기" : "+ 새 공지"}
              </button>
            </div>

            {newNoticeOpen && (
              <div className="p-3.5 border-b border-slate-200 bg-amber-50/40 space-y-2 shrink-0">
                <textarea
                  rows={3}
                  value={newNoticeDraft}
                  onChange={(e) => setNewNoticeDraft(e.target.value)}
                  placeholder="새 공지를 입력하면 상단 공지가 변경되고 기존 공지는 아래 이력에 보존됩니다."
                  className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 resize-none focus:outline-none focus:border-brand"
                />
                <div className="flex justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setNewNoticeOpen(false)}
                    className="px-2.5 py-1 rounded-lg border border-slate-200 bg-white text-[11px] font-bold text-slate-600"
                  >
                    취소
                  </button>
                  <button
                    type="button"
                    disabled={!newNoticeDraft.trim()}
                    onClick={() => {
                      onSavePinnedText(newNoticeDraft.trim());
                      setNewNoticeDraft("");
                      setNewNoticeOpen(false);
                    }}
                    className="px-3 py-1 rounded-lg bg-brand text-white text-[11px] font-extrabold disabled:opacity-50"
                  >
                    공지 등록
                  </button>
                </div>
              </div>
            )}

            <div className="flex-1 overflow-y-auto custom-scroll p-3.5 space-y-2.5 bg-slate-50/40">
              {noticeHistory.length === 0 ? (
                <div className="py-16 text-center text-xs text-slate-400 font-semibold">
                  등록된 공지 이력이 없습니다.
                </div>
              ) : (
                noticeHistory.map((nt) => {
                  const isCurrent = Boolean(pinnedText && pinnedText === nt.text);
                  return (
                    <div
                      key={nt.id}
                      className={`rounded-2xl border p-3.5 space-y-2 transition-colors ${
                        isCurrent
                          ? "bg-amber-50/80 border-amber-300 shadow-2xs"
                          : "bg-white border-slate-200/90"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <div className="flex items-center gap-1.5 min-w-0">
                          {isCurrent && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-500 text-white text-[9.5px] font-extrabold shrink-0">
                              현재 공지
                            </span>
                          )}
                          <span className="font-extrabold text-slate-800 truncate">
                            {nt.author_name || "구성원"}
                          </span>
                        </div>
                        <span className="text-slate-400 font-medium tabular-nums shrink-0">
                          {formatFullKoreanDateTime(nt.created_at)}
                        </span>
                      </div>
                      <p className="text-xs text-slate-800 font-medium leading-relaxed whitespace-pre-wrap break-words">
                        {nt.text}
                      </p>
                      <div className="pt-1 border-t border-slate-100 flex items-center justify-end gap-2 text-[11px]">
                        {nt.source_message_id && (
                          <button
                            type="button"
                            onClick={() =>
                              jumpToMsg(nt.source_message_id!)
                            }
                            className="font-bold text-slate-500 hover:text-brand mr-auto"
                          >
                            💬 원본 이동
                          </button>
                        )}
                        {isCurrent ? (
                          <button
                            type="button"
                            onClick={() => onSavePinnedText("")}
                            className="font-bold text-amber-800 hover:text-rose-600"
                          >
                            상단 숨기기
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              onSavePinnedText(nt.text, nt.source_message_id)
                            }
                            className="font-bold text-brand hover:underline"
                          >
                            📌 다시 상단 고정
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            if (confirm("이 공지 이력을 삭제하시겠습니까?")) {
                              onDeleteNoticeHistory(nt.id);
                            }
                          }}
                          className="font-bold text-slate-400 hover:text-rose-600"
                        >
                          삭제
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* ================================================================= */}
        {/* TAB 4: @ 멘션 리스트                                               */}
        {/* ================================================================= */}
        {activeTab === "MENTIONS" && (
          <div className="flex-1 flex flex-col min-h-0">
            <div className="px-3.5 py-2.5 border-b border-slate-100 bg-white shrink-0">
              <div className="grid grid-cols-2 gap-1 p-0.5 rounded-xl bg-slate-100">
                <button
                  type="button"
                  onClick={() => setMentionScope("ALL")}
                  className={`py-1.5 rounded-lg text-[11px] font-extrabold transition-colors ${
                    mentionScope === "ALL"
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-500 hover:text-slate-700"
                  }`}
                >
                  전체 멘션 ({mentionEntries.length})
                </button>
                <button
                  type="button"
                  onClick={() => setMentionScope("ME")}
                  className={`py-1.5 rounded-lg text-[11px] font-extrabold transition-colors ${
                    mentionScope === "ME"
                      ? "bg-white text-brand shadow-2xs"
                      : "text-slate-500 hover:text-slate-700"
                  }`}
                >
                  나를 멘션 ({myMentionCount})
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto custom-scroll divide-y divide-slate-100 bg-white">
              {filteredMentions.length === 0 ? (
                <div className="py-16 px-6 text-center space-y-2">
                  <div className="text-2xl font-black text-slate-300">@</div>
                  <div className="text-xs font-bold text-slate-500">
                    {mentionScope === "ME"
                      ? "나를 멘션한 메시지가 없습니다."
                      : "등록된 @멘션이 없습니다."}
                  </div>
                  <p className="text-[11px] text-slate-400">
                    채팅 입력창에서 <b>@</b>를 입력해 멤버나 전체를 멘션해
                    보세요.
                  </p>
                </div>
              ) : (
                filteredMentions.map((item) => (
                  <div
                    key={item.messageId}
                    onClick={() => jumpToMsg(item.messageId)}
                    className={`px-4 py-3.5 hover:bg-blue-50/40 cursor-pointer transition-colors space-y-1.5 ${
                      item.mentionsMe ? "bg-blue-50/20" : ""
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="font-extrabold text-slate-900 truncate">
                          {item.senderName}
                        </span>
                        {item.mentionsMe && (
                          <span className="px-1.5 py-0.2 rounded bg-blue-100 text-brand text-[9.5px] font-extrabold shrink-0">
                            ME
                          </span>
                        )}
                      </div>
                      <span className="text-slate-400 font-medium tabular-nums shrink-0">
                        {formatFullKoreanDateTime(item.createdAt)}
                      </span>
                    </div>
                    <p className="text-xs text-slate-700 font-medium leading-relaxed whitespace-pre-wrap break-words line-clamp-4">
                      {highlightMentions(item.text)}
                    </p>
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {item.tokens.map((tk) => (
                        <span
                          key={tk}
                          className="px-1.5 py-0.2 rounded bg-slate-100 text-slate-600 text-[10px] font-bold"
                        >
                          @{tk}
                        </span>
                      ))}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {/* ================================================================= */}
        {/* TAB 5: 👥 멤버 (접혀 있던 참여 멤버 현황)                          */}
        {/* ================================================================= */}
        {activeTab === "MEMBERS" && (
          <div className="flex-1 flex flex-col min-h-0">
            <div className="px-4 py-2.5 border-b border-slate-100 bg-white flex items-center justify-between gap-2 text-xs shrink-0">
              <div className="flex items-center gap-1.5">
                <span className="font-extrabold text-slate-800">
                  팀 허브 참여 멤버
                </span>
                <span className="font-bold text-slate-400">
                  총 {participants.length}명
                </span>
              </div>
              {onInviteMembers && (
                <button
                  type="button"
                  onClick={onInviteMembers}
                  className="px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-700 text-[11px] font-extrabold transition-colors shrink-0"
                >
                  👤+ 멤버 초대
                </button>
              )}
            </div>
            <div className="flex-1 overflow-y-auto custom-scroll p-3.5 space-y-2 bg-slate-50/40">
              {participants.map((p) => (
                <div
                  key={p.id}
                  className="px-3 py-2.5 rounded-xl bg-white border border-slate-200/80 flex items-center justify-between gap-2.5"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="relative w-8 h-8 rounded-full bg-slate-200 flex items-center justify-center text-xs font-extrabold text-slate-700 overflow-hidden shrink-0">
                      <span>{p.name.slice(0, 1)}</span>
                      {p.avatar && (
                        <img
                          src={p.avatar}
                          alt=""
                          className="absolute inset-0 w-full h-full object-cover"
                          onError={(e) => {
                            e.currentTarget.style.display = "none";
                          }}
                        />
                      )}
                    </div>
                    <div className="min-w-0">
                      <div className="text-xs font-extrabold text-slate-800 truncate flex items-center gap-1">
                        <span>{p.name}</span>
                        <span className="text-[10.5px] font-medium text-slate-400">
                          {p.pos}
                        </span>
                        {p.isMe && (
                          <span className="px-1 rounded bg-slate-800 text-white text-[9px] font-bold">
                            나
                          </span>
                        )}
                      </div>
                      <div className="text-[10.5px] text-slate-400 truncate">
                        {p.orgPath}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span
                      className={`px-1.5 py-0.5 rounded border text-[10px] font-extrabold ${p.status.cls}`}
                    >
                      {p.status.label}
                    </span>
                    {!p.isMe && p.rawInst && onQuickStartDirect && (
                      <button
                        type="button"
                        onClick={() => onQuickStartDirect(p.rawInst)}
                        title="1:1 대화 시작"
                        className="w-6 h-6 rounded-lg bg-slate-100 hover:bg-brand hover:text-white text-slate-500 text-[11px] flex items-center justify-center transition-colors"
                      >
                        💬
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ================================================================= */}
        {/* TAB 6: 🔍 통합 검색                                                */}
        {/* ================================================================= */}
        {activeTab === "SEARCH" && (
          <div className="flex-1 flex flex-col min-h-0">
            <div className="p-3.5 border-b border-slate-100 space-y-2 bg-white shrink-0">
              <div className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 border border-slate-200 focus-within:border-brand focus-within:bg-white">
                <span className="text-xs text-slate-400">🔍</span>
                <input
                  autoFocus
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="검색어를 입력하세요"
                  className="flex-1 bg-transparent text-xs font-bold text-slate-800 outline-none min-w-0"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    className="text-xs text-slate-400 hover:text-slate-700 font-bold"
                  >
                    ✕
                  </button>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <select
                  value={searchMemberFilter}
                  onChange={(e) => setSearchMemberFilter(e.target.value)}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-[11.5px] font-bold text-slate-700 focus:outline-none focus:border-brand"
                >
                  <option value="ALL">멤버 전체</option>
                  {memberFilterNames.map((nm) => (
                    <option key={nm} value={nm}>
                      {nm}
                    </option>
                  ))}
                </select>
                <select
                  value={searchTypeFilter}
                  onChange={(e) =>
                    setSearchTypeFilter(
                      e.target.value as
                        | "ALL"
                        | "FILE"
                        | "LINK"
                        | "IMPORTANT"
                        | "MENTION"
                    )
                  }
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 text-[11.5px] font-bold text-slate-700 focus:outline-none focus:border-brand"
                >
                  <option value="ALL">콘텐츠 전체</option>
                  <option value="FILE">파일 · 이미지</option>
                  <option value="LINK">링크</option>
                  <option value="IMPORTANT">중요 설정</option>
                  <option value="MENTION">@멘션</option>
                </select>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto custom-scroll divide-y divide-slate-100 bg-white">
              {!searchQuery.trim() &&
              searchMemberFilter === "ALL" &&
              searchTypeFilter === "ALL" ? (
                <div className="py-16 px-6 text-center text-xs text-slate-400 leading-relaxed">
                  팀 허브에 등록된 콘텐츠를 검색해 보세요.
                  <br />
                  작성자별, 콘텐츠 타입별로 옵션을 선택하여 볼 수 있습니다.
                </div>
              ) : searchResults.length === 0 ? (
                <div className="py-16 text-center text-xs text-slate-400 font-semibold">
                  일치하는 검색 결과가 없습니다.
                </div>
              ) : (
                searchResults.map((r) => (
                  <div
                    key={r.messageId}
                    onClick={() => jumpToMsg(r.messageId)}
                    className="px-4 py-3 hover:bg-slate-50 cursor-pointer space-y-1 transition-colors"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <div className="flex items-center gap-1 min-w-0">
                        <span className="font-extrabold text-slate-800 truncate">
                          {r.senderName}
                        </span>
                        {r.isImportant && <span title="중요">🚩</span>}
                        {r.hasFile && <span title="파일">📎</span>}
                        {r.hasMention && (
                          <span className="text-[10px] font-extrabold text-brand">
                            @
                          </span>
                        )}
                      </div>
                      <span className="text-slate-400 tabular-nums shrink-0">
                        {formatFullKoreanDateTime(r.createdAt)}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 line-clamp-3 break-words">
                      {r.preview}
                    </p>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </aside>

      {previewImage && (
        <ChatImageLightbox
          url={previewImage.url}
          name={previewImage.name}
          size={previewImage.size}
          onClose={() => setPreviewImage(null)}
        />
      )}
      {previewDoc && (
        <ChatDocumentViewerModal
          url={previewDoc.url}
          name={previewDoc.name}
          size={previewDoc.size}
          onClose={() => setPreviewDoc(null)}
        />
      )}
    </>
  );
}
