// src/components/hq/messenger/ChatBubbleBody.tsx
"use client";

import React from "react";
import {
  formatChatFileSize,
  getFileExtensionEmoji,
  parseChatMessageContent,
  scrollToChatMessageElement,
} from "@/lib/hq/chatMessageHelper";

export type ChatBubbleTone = "dark" | "yellow" | "light";

interface Props {
  content: string;
  tone: ChatBubbleTone;
  onJumpToMessage?: (messageId: string) => void;
}

export default function ChatBubbleBody({
  content,
  tone,
  onJumpToMessage,
}: Props) {
  const parsed = parseChatMessageContent(content);
  const isDark = tone === "dark";
  const isYellow = tone === "yellow";

  const replyBoxClass = isDark
    ? "bg-white/12 border-l-2 border-amber-300 text-slate-100 hover:bg-white/18"
    : isYellow
    ? "bg-black/8 border-l-2 border-slate-800/60 text-slate-900 hover:bg-black/12"
    : "bg-slate-100 border-l-2 border-brand text-slate-700 hover:bg-slate-200/70";

  const replySubClass = isDark
    ? "text-slate-300"
    : isYellow
    ? "text-slate-700"
    : "text-slate-500";

  const fileCardClass = isDark
    ? "bg-white/12 border-white/20 text-white hover:bg-white/20"
    : isYellow
    ? "bg-white/85 border-amber-400/60 text-slate-900 hover:bg-white"
    : "bg-slate-50 border-slate-200 text-slate-800 hover:bg-slate-100";

  const fileMetaClass = isDark ? "text-slate-300" : "text-slate-500";

  const handleReplyClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!parsed.reply?.id) return;
    if (onJumpToMessage) {
      onJumpToMessage(parsed.reply.id);
    } else {
      scrollToChatMessageElement(parsed.reply.id);
    }
  };

  return (
    <div className="space-y-1.5">
      {parsed.reply && (
        <button
          type="button"
          onClick={handleReplyClick}
          className={`w-full text-left rounded-lg px-2.5 py-1.5 transition-colors cursor-pointer ${replyBoxClass}`}
          title="원본 메시지로 이동"
        >
          <div className="text-[11.5px] font-extrabold truncate">
            ↩ {parsed.reply.sender}님에게 답장
          </div>
          <div className={`text-[11.5px] truncate mt-0.5 ${replySubClass}`}>
            {parsed.reply.text || "메시지 보기"}
          </div>
        </button>
      )}

      {parsed.attachment?.kind === "image" && (
        <div className="space-y-1">
          <img
            src={parsed.attachment.url}
            alt={parsed.attachment.name || "첨부 이미지"}
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              window.open(parsed.attachment?.url, "_blank");
            }}
            className="max-w-[210px] sm:max-w-[240px] max-h-[250px] rounded-xl border border-black/10 object-cover cursor-pointer"
          />
          <a
            href={parsed.attachment.url}
            target="_blank"
            rel="noreferrer"
            download={parsed.attachment.name}
            onClick={(e: React.MouseEvent) => e.stopPropagation()}
            className={`inline-flex items-center gap-1 text-[11px] font-bold underline ${fileMetaClass}`}
          >
            <span>원본 열기 · 저장</span>
            {parsed.attachment.size ? (
              <span>({formatChatFileSize(parsed.attachment.size)})</span>
            ) : null}
          </a>
        </div>
      )}

      {parsed.attachment?.kind === "file" && (
        <a
          href={parsed.attachment.url}
          target="_blank"
          rel="noreferrer"
          download={parsed.attachment.name}
          onClick={(e: React.MouseEvent) => e.stopPropagation()}
          className={`flex items-center gap-2.5 rounded-xl border px-3 py-2 transition-colors max-w-[260px] ${fileCardClass}`}
        >
          <span className="text-xl shrink-0">
            {getFileExtensionEmoji(parsed.attachment.name)}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[12.5px] font-extrabold truncate underline">
              {parsed.attachment.name}
            </span>
            <span className={`block text-[11px] font-semibold ${fileMetaClass}`}>
              {formatChatFileSize(parsed.attachment.size)
                ? `${formatChatFileSize(parsed.attachment.size)} · 다운로드`
                : "첨부파일 열기 · 다운로드"}
            </span>
          </span>
        </a>
      )}

      {parsed.text && (
        <div className="whitespace-pre-wrap break-words">
          {parsed.text.split("\n").map((line, i, arr) => (
            <React.Fragment key={i}>
              {line}
              {i < arr.length - 1 && <br />}
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
