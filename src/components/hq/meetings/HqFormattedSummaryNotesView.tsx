// src/components/hq/meetings/HqFormattedSummaryNotesView.tsx
"use client";

import React, { useEffect, useMemo, useState } from "react";
import { splitSummaryNotesIntoSegments } from "@/lib/hq/meetingSpeakerMapper";

interface Props {
  summaryNotes: string;
  meetingKey?: string;
  largeFont?: boolean;
  mobile?: boolean;
}

export default function HqFormattedSummaryNotesView({
  summaryNotes,
  meetingKey,
  largeFont = false,
  mobile = false,
}: Props) {
  const [openIndices, setOpenIndices] = useState<Set<number>>(() => new Set());

  useEffect(() => {
    setOpenIndices(new Set());
  }, [meetingKey]);

  const segments = useMemo(
    () => splitSummaryNotesIntoSegments(summaryNotes),
    [summaryNotes]
  );

  const textSizeCls = largeFont
    ? "text-[14.5px]"
    : mobile
      ? "text-[13.5px]"
      : "text-[12.5px]";

  const toggleIndex = (idx: number) => {
    setOpenIndices((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  if (segments.length === 0) return null;

  return (
    <div
      className={`${
        mobile
          ? "rounded-2xl bg-blue-50/40 border border-blue-200 p-3.5"
          : "rounded-xl bg-blue-50/35 border border-blue-100 p-4"
      } space-y-3`}
    >
      {segments.map((seg, idx) => {
        if (seg.kind === "text") {
          return (
            <div
              key={`txt-${idx}`}
              className={`whitespace-pre-wrap text-slate-800 font-medium leading-relaxed ${textSizeCls}`}
            >
              {seg.content}
            </div>
          );
        }

        const isOpen = openIndices.has(idx);
        const speakerCount = new Set(seg.turns.map((t) => t.speaker)).size;
        const countLabel =
          seg.turns.length > 0
            ? `${seg.turns.length}구간`
            : `${seg.rawText.split(/\r?\n/).filter(Boolean).length}줄`;

        return (
          <div
            key={`dlg-${idx}`}
            className="rounded-xl bg-white border border-slate-200/90 shadow-2xs overflow-hidden"
          >
            <button
              type="button"
              onClick={() => toggleIndex(idx)}
              aria-expanded={isOpen}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-50 transition-colors"
            >
              <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                <span className="text-sm leading-none">🗣️</span>
                <span
                  className={`font-extrabold text-slate-800 ${
                    mobile ? "text-[13px]" : "text-xs"
                  }`}
                >
                  {seg.headerTitle}
                </span>
                <span className="px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-600 text-[11px] font-bold">
                  {countLabel}
                </span>
                {speakerCount > 0 && (
                  <span className="px-1.5 py-0.5 rounded-md bg-indigo-50 text-indigo-700 text-[11px] font-bold">
                    화자 {speakerCount}명
                  </span>
                )}
              </div>
              <span className="shrink-0 px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 text-[11px] font-extrabold">
                {isOpen ? "접기 ▲" : "펼치기 ▼"}
              </span>
            </button>

            {isOpen && (
              <div className="border-t border-slate-100 px-3.5 py-3 bg-slate-50/40 max-h-80 overflow-y-auto space-y-2">
                {seg.turns.length > 0 ? (
                  seg.turns.map((turn, tIdx) => (
                    <div
                      key={tIdx}
                      className={`leading-relaxed ${
                        largeFont
                          ? "text-[14px]"
                          : mobile
                            ? "text-[13px]"
                            : "text-xs"
                      }`}
                    >
                      <span className="inline-block px-1.5 py-0.5 rounded bg-slate-200/75 text-slate-800 font-extrabold text-[11px] mr-1.5">
                        {turn.speaker}
                      </span>
                      <span className="text-slate-700 whitespace-pre-wrap">
                        {turn.text}
                      </span>
                    </div>
                  ))
                ) : (
                  <div
                    className={`whitespace-pre-wrap text-slate-700 leading-relaxed ${textSizeCls}`}
                  >
                    {seg.rawText}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
