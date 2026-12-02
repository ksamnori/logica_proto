// src/components/hq/messenger/HqRoomNoticeHistoryModal.tsx
"use client";

import React, { useState } from "react";
import { scrollToChatMessageElement } from "@/lib/hq/chatMessageHelper";
import type { HqChatNoticeHistoryItem } from "@/lib/hq/messengerHubTypes";

interface Props {
  isOpen: boolean;
  roomName: string;
  currentPin: string;
  history: HqChatNoticeHistoryItem[];
  onClose: () => void;
  onSavePin: (text: string, sourceMessageId?: string) => void;
  onDeleteHistory: (noticeId: string) => void;
}

function formatDateTime(iso?: string | null): string {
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

export default function HqRoomNoticeHistoryModal({
  isOpen,
  roomName,
  currentPin,
  history,
  onClose,
  onSavePin,
  onDeleteHistory,
}: Props) {
  const [composerOpen, setComposerOpen] = useState(false);
  const [draft, setDraft] = useState("");

  if (!isOpen) return null;

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[10050] bg-slate-900/45 backdrop-blur-[1px] flex items-center justify-center p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden flex flex-col max-h-[82vh]"
      >
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3 bg-amber-50/50">
          <div className="min-w-0">
            <h3 className="text-sm font-extrabold text-slate-900 flex items-center gap-1.5 truncate">
              <span>📌</span>
              <span className="truncate">{roomName} · 공지 히스토리</span>
              <span className="px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10.5px] font-extrabold shrink-0">
                {history.length}건
              </span>
            </h3>
            <p className="text-[11px] text-slate-500 mt-0.5">
              현재 상단 공지와 이전에 등록된 과거 공지를 모두 확인할 수 있습니다.
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                setDraft("");
                setComposerOpen((v) => !v);
              }}
              className="px-2.5 py-1.5 rounded-lg bg-brand hover:bg-brand-hover text-white text-[11px] font-extrabold"
            >
              {composerOpen ? "작성 닫기" : "+ 새 공지"}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="w-7 h-7 rounded-lg hover:bg-slate-200/70 text-slate-500 font-bold"
            >
              ✕
            </button>
          </div>
        </div>

        {composerOpen && (
          <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50 space-y-2">
            <textarea
              rows={3}
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="새 공지를 입력하면 상단 공지가 변경되고 이전 공지는 아래 이력에 보존됩니다."
              className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 resize-none focus:outline-none focus:border-brand"
            />
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setComposerOpen(false)}
                className="px-3 py-1 rounded-lg border border-slate-200 bg-white text-[11px] font-bold text-slate-600"
              >
                취소
              </button>
              <button
                type="button"
                disabled={!draft.trim()}
                onClick={() => {
                  onSavePin(draft.trim());
                  setDraft("");
                  setComposerOpen(false);
                }}
                className="px-3.5 py-1 rounded-lg bg-brand text-white text-[11px] font-extrabold disabled:opacity-50"
              >
                공지 등록
              </button>
            </div>
          </div>
        )}

        <div className="flex-1 overflow-y-auto custom-scroll p-4 space-y-2.5 bg-slate-50/40">
          {history.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400 font-semibold">
              등록된 공지 이력이 없습니다.
            </div>
          ) : (
            history.map((nt) => {
              const isCurrent = Boolean(currentPin && currentPin === nt.text);
              return (
                <div
                  key={nt.id}
                  className={`rounded-xl border p-3.5 space-y-2 ${
                    isCurrent
                      ? "bg-amber-50/90 border-amber-300 shadow-2xs"
                      : "bg-white border-slate-200"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <div className="flex items-center gap-1.5 min-w-0">
                      {isCurrent && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-500 text-white text-[10px] font-extrabold shrink-0">
                          현재 공지
                        </span>
                      )}
                      <span className="font-extrabold text-slate-800 truncate">
                        {nt.author_name || "구성원"}
                      </span>
                    </div>
                    <span className="text-slate-400 tabular-nums shrink-0">
                      {formatDateTime(nt.created_at)}
                    </span>
                  </div>
                  <p className="text-xs text-slate-800 font-medium leading-relaxed whitespace-pre-wrap break-words">
                    {nt.text}
                  </p>
                  <div className="pt-1.5 border-t border-slate-100 flex items-center justify-end gap-2.5 text-[11px]">
                    {nt.source_message_id && (
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          scrollToChatMessageElement(nt.source_message_id!);
                        }}
                        className="font-bold text-slate-500 hover:text-brand mr-auto"
                      >
                        💬 원본 메시지 이동
                      </button>
                    )}
                    {isCurrent ? (
                      <button
                        type="button"
                        onClick={() => onSavePin("")}
                        className="font-bold text-amber-800 hover:text-rose-600"
                      >
                        상단 숨기기
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onSavePin(nt.text, nt.source_message_id)}
                        className="font-bold text-brand hover:underline"
                      >
                        📌 상단 공지로 다시 고정
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        if (confirm("이 공지 이력을 삭제하시겠습니까?")) {
                          onDeleteHistory(nt.id);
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
    </div>
  );
}
