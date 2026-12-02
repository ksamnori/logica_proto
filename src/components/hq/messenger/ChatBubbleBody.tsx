// src/components/hq/messenger/ChatBubbleBody.tsx
"use client";

import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  buildAttachmentProxyUrl,
  formatChatFileSize,
  getFileExtensionEmoji,
  parseChatMessageContent,
  scrollToChatMessageElement,
  shareChatAttachmentFile,
  triggerChatAttachmentDownload,
} from "@/lib/hq/chatMessageHelper";
import { pushHqOverlayBackHandler } from "@/lib/hq/overlayBackStack";

export type ChatBubbleTone = "dark" | "yellow" | "light";

interface Props {
  content: string;
  tone: ChatBubbleTone;
  onJumpToMessage?: (messageId: string) => void;
}

const TEXT_PREVIEW_EXTS = new Set(["txt", "csv", "md", "json", "log"]);
const GOOGLE_VIEWER_EXTS = new Set([
  "pdf",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "ppt",
  "pptx",
  "hwp",
]);

function getLowerExt(fileName: string): string {
  return (fileName.split(".").pop() || "").toLowerCase();
}

export function ChatImageLightbox({
  url,
  name,
  size,
  onClose,
}: {
  url: string;
  name: string;
  size?: number;
  onClose: () => void;
}) {
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    const cleanupBack = pushHqOverlayBackHandler(onClose);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      cleanupBack();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const handleSave = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (downloading) return;
    setDownloading(true);
    try {
      const shared = await shareChatAttachmentFile(url, name || "image.png");
      if (!shared) {
        await triggerChatAttachmentDownload(url, name || "image.png");
      }
    } finally {
      setDownloading(false);
    }
  };

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      onClick={(e: React.MouseEvent<HTMLDivElement>) => {
        e.stopPropagation();
        onClose();
      }}
      className="fixed inset-0 z-[9999] bg-black/92 backdrop-blur-[2px] flex flex-col select-none"
    >
      {/* 상단 컨트롤 바: 좌측 파일명/저장, 우측 X 닫기 버튼 */}
      <div
        onClick={(e: React.MouseEvent<HTMLDivElement>) => e.stopPropagation()}
        className="pt-[max(0.85rem,env(safe-area-inset-top))] px-4 pb-3 flex items-center justify-between gap-3 bg-gradient-to-b from-black/70 to-transparent shrink-0 z-10"
      >
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-bold text-white truncate">
            {name || "첨부 이미지"}
          </div>
          {formatChatFileSize(size) && (
            <div className="text-[11.5px] text-white/70">
              {formatChatFileSize(size)} · 화면을 터치하면 닫힙니다
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleSave}
            className="h-10 px-3.5 rounded-full bg-white/15 hover:bg-white/25 active:bg-white/30 border border-white/25 text-white text-[12.5px] font-extrabold flex items-center gap-1.5 cursor-pointer"
          >
            <span>⬇</span>
            <span>{downloading ? "처리 중…" : "저장"}</span>
          </button>

          <button
            type="button"
            onClick={(e: React.MouseEvent<HTMLButtonElement>) => {
              e.stopPropagation();
              onClose();
            }}
            aria-label="이미지 닫기"
            className="w-10 h-10 rounded-full bg-white/20 hover:bg-white/30 active:bg-white/40 border border-white/30 text-white text-[18px] font-extrabold flex items-center justify-center cursor-pointer"
          >
            ✕
          </button>
        </div>
      </div>

      {/* 중앙 원본 이미지 영역 (이미지 자체나 배경 어디를 터치해도 즉시 닫힘) */}
      <div className="flex-1 min-h-0 flex items-center justify-center p-3 overflow-auto">
        <img
          src={url}
          alt={name || "첨부 이미지 원본"}
          onClick={(e: React.MouseEvent<HTMLImageElement>) => {
            e.stopPropagation();
            onClose();
          }}
          className="max-w-full max-h-full object-contain rounded-lg shadow-2xl cursor-zoom-out"
        />
      </div>
    </div>,
    document.body
  );
}

export function ChatDocumentViewerModal({
  url,
  name,
  size,
  onClose,
}: {
  url: string;
  name: string;
  size?: number;
  onClose: () => void;
}) {
  const ext = getLowerExt(name);
  const isTextPreview = TEXT_PREVIEW_EXTS.has(ext);
  const canEmbedViewer = GOOGLE_VIEWER_EXTS.has(ext);

  const [textBody, setTextBody] = useState<string | null>(null);
  const [textLoading, setTextLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<"download" | "share" | null>(
    null
  );
  const canWebShare =
    typeof navigator !== "undefined" && typeof navigator.share === "function";

  useEffect(() => {
    const cleanupBack = pushHqOverlayBackHandler(onClose);
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      cleanupBack();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  useEffect(() => {
    if (!isTextPreview) return;
    let cancelled = false;
    setTextLoading(true);
    const proxyInlineUrl = buildAttachmentProxyUrl(url, name, "inline");
    fetch(proxyInlineUrl)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error("load failed"))))
      .then((txt) => {
        if (!cancelled) setTextBody(txt.slice(0, 100_000));
      })
      .catch(() => {
        if (!cancelled) setTextBody(null);
      })
      .finally(() => {
        if (!cancelled) setTextLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isTextPreview, name, url]);

  const handleDownload = async () => {
    if (busyAction) return;
    setBusyAction("download");
    try {
      await triggerChatAttachmentDownload(url, name);
    } finally {
      setBusyAction(null);
    }
  };

  const handleShareOrSave = async () => {
    if (busyAction) return;
    setBusyAction("share");
    try {
      const ok = await shareChatAttachmentFile(url, name);
      if (!ok) {
        await triggerChatAttachmentDownload(url, name);
      }
    } finally {
      setBusyAction(null);
    }
  };

  if (typeof document === "undefined") return null;

  const cleanPublicUrl = url.split("#")[0];
  const googleDocsEmbedUrl = `https://docs.google.com/gview?embedded=true&url=${encodeURIComponent(
    cleanPublicUrl
  )}`;

  return createPortal(
    <div
      onClick={(e: React.MouseEvent<HTMLDivElement>) => {
        e.stopPropagation();
        onClose();
      }}
      className="fixed inset-0 z-[9999] bg-slate-900/80 backdrop-blur-[2px] flex flex-col"
    >
      <div
        onClick={(e: React.MouseEvent<HTMLDivElement>) => e.stopPropagation()}
        className="flex-1 flex flex-col bg-white w-full max-w-3xl mx-auto my-0 sm:my-6 sm:rounded-2xl overflow-hidden shadow-2xl"
      >
        {/* 상단 헤더 */}
        <div className="pt-[max(0.75rem,env(safe-area-inset-top))] px-4 pb-3 border-b border-slate-200 flex items-center justify-between gap-2 bg-white shrink-0">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <span className="text-2xl shrink-0">
              {getFileExtensionEmoji(name)}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[14px] font-extrabold text-slate-900 truncate">
                {name}
              </div>
              <div className="text-[11.5px] font-semibold text-slate-500">
                {formatChatFileSize(size) || "첨부 문서"}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="문서 미리보기 닫기"
            className="w-9 h-9 rounded-full bg-slate-100 hover:bg-slate-200 active:bg-slate-300 text-slate-700 text-[16px] font-extrabold flex items-center justify-center shrink-0 cursor-pointer"
          >
            ✕
          </button>
        </div>

        {/* 본문 미리보기 영역 */}
        <div className="flex-1 min-h-0 bg-slate-50 overflow-auto flex flex-col">
          {isTextPreview ? (
            <div className="p-4 flex-1">
              {textLoading ? (
                <div className="py-16 text-center text-sm font-bold text-slate-400">
                  문서 내용을 불러오는 중입니다…
                </div>
              ) : textBody !== null ? (
                <pre className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-slate-800 bg-white border border-slate-200 rounded-xl p-4 font-mono">
                  {textBody}
                </pre>
              ) : (
                <div className="py-16 text-center text-sm font-semibold text-slate-500">
                  미리보기를 불러올 수 없습니다. 아래 저장 버튼을 이용해 주세요.
                </div>
              )}
            </div>
          ) : canEmbedViewer ? (
            <iframe
              title={name}
              src={googleDocsEmbedUrl}
              className="w-full flex-1 border-0 bg-white"
            />
          ) : (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
              <div className="w-16 h-16 rounded-2xl bg-white border border-slate-200 shadow-xs flex items-center justify-center text-3xl">
                {getFileExtensionEmoji(name)}
              </div>
              <div className="text-[15px] font-extrabold text-slate-900 break-all max-w-sm">
                {name}
              </div>
              <div className="text-[13px] text-slate-500 leading-relaxed">
                아래 버튼을 눌러 기기에 다운로드하거나 연결된 앱으로 바로 열 수 있습니다.
              </div>
            </div>
          )}
        </div>

        {/* 하단 저장 / 공유 액션 바 */}
        <div className="px-4 pt-3 pb-[max(0.85rem,env(safe-area-inset-bottom))] border-t border-slate-200 bg-white flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={() => void handleDownload()}
            className="flex-1 py-3 rounded-xl bg-slate-900 hover:bg-slate-800 active:bg-slate-950 text-white text-[13.5px] font-extrabold flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
          >
            <span>⬇</span>
            <span>
              {busyAction === "download" ? "다운로드 준비 중…" : "다운로드"}
            </span>
          </button>

          {canWebShare && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleShareOrSave()}
              className="flex-1 py-3 rounded-xl bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800 text-white text-[13.5px] font-extrabold flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              <span>📤</span>
              <span>
                {busyAction === "share" ? "열기 중…" : "내 파일 저장 · 공유"}
              </span>
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

export default function ChatBubbleBody({
  content,
  tone,
  onJumpToMessage,
}: Props) {
  const [imageLightboxOpen, setImageLightboxOpen] = useState(false);
  const [docViewerOpen, setDocViewerOpen] = useState(false);
  const [quickSaving, setQuickSaving] = useState(false);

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
    ? "bg-white/14 border-white/25 text-white hover:bg-white/22 active:bg-white/28"
    : isYellow
    ? "bg-white/92 border-amber-500/50 text-slate-900 hover:bg-white active:bg-amber-50"
    : "bg-slate-50 border-slate-200 text-slate-800 hover:bg-slate-100 active:bg-slate-200/70";

  const fileMetaClass = isDark ? "text-slate-300" : "text-slate-500";

  const handleReplyClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!parsed.reply?.id) return;
    if (onJumpToMessage) {
      onJumpToMessage(parsed.reply.id);
    } else {
      scrollToChatMessageElement(parsed.reply.id);
    }
  };

  const handleQuickDownload = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!parsed.attachment || quickSaving) return;
    setQuickSaving(true);
    try {
      await triggerChatAttachmentDownload(
        parsed.attachment.url,
        parsed.attachment.name
      );
    } finally {
      setQuickSaving(false);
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
            onClick={(e: React.MouseEvent<HTMLImageElement>) => {
              e.stopPropagation();
              setImageLightboxOpen(true);
            }}
            className="max-w-[210px] sm:max-w-[240px] max-h-[250px] rounded-xl border border-black/10 object-cover cursor-pointer active:opacity-90"
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={(e: React.MouseEvent<HTMLButtonElement>) => {
                e.stopPropagation();
                setImageLightboxOpen(true);
              }}
              className={`inline-flex items-center gap-1 text-[11.5px] font-bold underline cursor-pointer ${fileMetaClass}`}
            >
              <span>원본 보기</span>
              {parsed.attachment.size ? (
                <span>({formatChatFileSize(parsed.attachment.size)})</span>
              ) : null}
            </button>
            <span className={`text-[10px] ${fileMetaClass}`}>·</span>
            <button
              type="button"
              onClick={handleQuickDownload}
              className={`inline-flex items-center gap-0.5 text-[11.5px] font-bold underline cursor-pointer ${fileMetaClass}`}
            >
              <span>{quickSaving ? "저장 중…" : "저장"}</span>
            </button>
          </div>

          {imageLightboxOpen && (
            <ChatImageLightbox
              url={parsed.attachment.url}
              name={parsed.attachment.name}
              size={parsed.attachment.size}
              onClose={() => setImageLightboxOpen(false)}
            />
          )}
        </div>
      )}

      {parsed.attachment?.kind === "file" && (
        <>
          <div
            role="button"
            tabIndex={0}
            onClick={(e: React.MouseEvent<HTMLDivElement>) => {
              e.stopPropagation();
              setDocViewerOpen(true);
            }}
            onKeyDown={(e: React.KeyboardEvent<HTMLDivElement>) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                e.stopPropagation();
                setDocViewerOpen(true);
              }
            }}
            className={`flex items-center gap-2.5 rounded-xl border px-3 py-2.5 transition-all max-w-[268px] cursor-pointer select-none ${fileCardClass}`}
          >
            <span className="text-xl shrink-0">
              {getFileExtensionEmoji(parsed.attachment.name)}
            </span>
            <span className="min-w-0 flex-1 text-left">
              <span className="block text-[13px] font-extrabold truncate underline">
                {parsed.attachment.name}
              </span>
              <span
                className={`block text-[11px] font-semibold mt-0.5 ${fileMetaClass}`}
              >
                {formatChatFileSize(parsed.attachment.size)
                  ? `${formatChatFileSize(parsed.attachment.size)} · 터치하여 열기`
                  : "터치하여 미리보기 · 저장"}
              </span>
            </span>
            <button
              type="button"
              onClick={handleQuickDownload}
              title="파일 바로 저장"
              className="w-8 h-8 rounded-lg bg-black/8 hover:bg-black/15 active:bg-black/25 flex items-center justify-center text-[13px] font-extrabold shrink-0 cursor-pointer"
            >
              {quickSaving ? "…" : "⬇"}
            </button>
          </div>

          {docViewerOpen && (
            <ChatDocumentViewerModal
              url={parsed.attachment.url}
              name={parsed.attachment.name}
              size={parsed.attachment.size}
              onClose={() => setDocViewerOpen(false)}
            />
          )}
        </>
      )}

      {parsed.text && (
        <div className="whitespace-pre-wrap break-words">
          {parsed.text.split("\n").map((line: string, i: number, arr: string[]) => (
            <React.Fragment key={i}>
              {line.split(/(@[가-힣a-zA-Z0-9_]+)/g).map((seg, j) =>
                seg.startsWith("@") && seg.length > 1 ? (
                  <span
                    key={j}
                    className={`inline-block px-1 py-0.2 rounded font-extrabold ${
                      isDark
                        ? "bg-sky-400/25 text-sky-200"
                        : isYellow
                          ? "bg-amber-400/35 text-amber-950"
                          : "bg-blue-50 text-brand"
                    }`}
                  >
                    {seg}
                  </span>
                ) : (
                  <React.Fragment key={j}>{seg}</React.Fragment>
                )
              )}
              {i < arr.length - 1 && <br />}
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
