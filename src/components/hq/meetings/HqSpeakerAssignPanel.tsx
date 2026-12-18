// src/components/hq/meetings/HqSpeakerAssignPanel.tsx
"use client";

import React, { useMemo, useState } from "react";
import type { SpeakerProfile } from "@/lib/hq/meetingSpeakerMapper";
import { resolveHiddenOrgNodeInfo } from "@/lib/hq/messengerOrgFilter";
import { resolveMemberDisplayPosition } from "@/lib/hq/orgTreeHelper";
import type {
  HqMeetingAttendee,
  HqMember,
  HqOrgChartNode,
} from "@/lib/hq/types";

interface Props {
  speakers: SpeakerProfile[];
  speakerMap: Record<string, string>;
  onChangeSpeakerMap: (next: Record<string, string>) => void;
  meetingAttendees?: HqMeetingAttendee[];
  allMembers?: HqMember[];
  orgNodes?: HqOrgChartNode[] | null;
  /** 배정된 실명 기준으로 AI 요약을 다시 생성하는 액션 (선택) */
  onReanalyzeAiSummary?: () => void | Promise<void>;
  isReanalyzingAi?: boolean;
  /** 이미 저장된 회의록에서 바로 치환·저장하는 액션 (선택) */
  onSaveToMeeting?: () => void | Promise<void>;
  isSavingToMeeting?: boolean;
  compact?: boolean;
}

const CUSTOM_OPTION_VALUE = "__CUSTOM_SPEAKER__";

export default function HqSpeakerAssignPanel({
  speakers,
  speakerMap,
  onChangeSpeakerMap,
  meetingAttendees = [],
  allMembers = [],
  orgNodes = null,
  onReanalyzeAiSummary,
  isReanalyzingAi = false,
  onSaveToMeeting,
  isSavingToMeeting = false,
  compact = false,
}: Props) {
  const [customModeBySpeaker, setCustomModeBySpeaker] = useState<
    Record<string, boolean>
  >({});

  const { attendeeCandidates, otherHqCandidates, allKnownNames } =
    useMemo(() => {
      const { hiddenOrgNames } = resolveHiddenOrgNodeInfo(orgNodes);
      const seenNames = new Set<string>();
      const attList: Array<{ name: string; label: string }> = [];

      for (const att of meetingAttendees) {
        const clean = (att.name || "").trim();
        if (!clean || seenNames.has(clean)) continue;
        seenNames.add(clean);
        attList.push({
          name: clean,
          label: att.department ? `${clean} (${att.department})` : clean,
        });
      }

      const otherList: Array<{ name: string; label: string }> = [];
      const activeHq = allMembers
        .filter(
          (m) =>
            m.work_status === "재직" &&
            !m.is_ghost &&
            m.rank_code !== "SUPER_ADMIN" &&
            !hiddenOrgNames.has((m.department || "").trim())
        )
        .sort((a, b) => a.name.localeCompare(b.name, "ko"));

      for (const m of activeHq) {
        const clean = (m.name || "").trim();
        if (!clean || seenNames.has(clean)) continue;
        seenNames.add(clean);
        const pos = resolveMemberDisplayPosition(m);
        otherList.push({
          name: clean,
          label: `${clean}${pos ? ` ${pos}` : ""}${
            m.department ? ` (${m.department})` : ""
          }`,
        });
      }

      return {
        attendeeCandidates: attList,
        otherHqCandidates: otherList,
        allKnownNames: seenNames,
      };
    }, [meetingAttendees, allMembers, orgNodes]);

  if (speakers.length === 0) return null;

  const mappedCount = speakers.filter((sp) => {
    const assigned = (speakerMap[sp.rawSpeaker] || "").trim();
    return Boolean(assigned) && assigned !== sp.rawSpeaker;
  }).length;

  const handleSelectChange = (rawSpeaker: string, val: string) => {
    if (val === CUSTOM_OPTION_VALUE) {
      setCustomModeBySpeaker((prev) => ({ ...prev, [rawSpeaker]: true }));
      const current = (speakerMap[rawSpeaker] || "").trim();
      if (allKnownNames.has(current)) {
        onChangeSpeakerMap({ ...speakerMap, [rawSpeaker]: "" });
      }
      return;
    }

    setCustomModeBySpeaker((prev) => ({ ...prev, [rawSpeaker]: false }));
    const next = { ...speakerMap };
    if (!val) {
      delete next[rawSpeaker];
    } else {
      next[rawSpeaker] = val;
    }
    onChangeSpeakerMap(next);
  };

  const handleCustomInput = (rawSpeaker: string, val: string) => {
    onChangeSpeakerMap({
      ...speakerMap,
      [rawSpeaker]: val,
    });
  };

  const handleResetAll = () => {
    setCustomModeBySpeaker({});
    onChangeSpeakerMap({});
  };

  return (
    <div className="rounded-2xl border border-indigo-200 bg-indigo-50/55 p-3.5 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-sm">👥</span>
          <span
            className={`font-extrabold text-indigo-950 ${
              compact ? "text-xs" : "text-[13px]"
            }`}
          >
            분리된 화자 → 회의 참석자 배정
          </span>
          <span className="px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-800 text-[10.5px] font-extrabold">
            {speakers.length}명 감지
            {mappedCount > 0 ? ` · ${mappedCount}명 배정됨` : ""}
          </span>
        </div>

        {mappedCount > 0 && (
          <button
            type="button"
            onClick={handleResetAll}
            className="text-[11px] font-bold text-slate-500 hover:text-rose-600"
          >
            배정 초기화
          </button>
        )}
      </div>

      <p className="text-[11.5px] text-slate-600 font-medium leading-snug">
        각 화자의 예시 발언을 확인하고 실제 참석자를 선택하면 대화록 전체 화자 이름이 일괄 변경됩니다.
      </p>

      <div className="space-y-2">
        {speakers.map((sp) => {
          const currentVal = speakerMap[sp.rawSpeaker] ?? "";
          const trimmedVal = currentVal.trim();
          const isCustomActive =
            Boolean(customModeBySpeaker[sp.rawSpeaker]) ||
            (Boolean(trimmedVal) &&
              trimmedVal !== sp.rawSpeaker &&
              !allKnownNames.has(trimmedVal));

          const selectValue = isCustomActive
            ? CUSTOM_OPTION_VALUE
            : allKnownNames.has(trimmedVal)
              ? trimmedVal
              : "";

          const isMapped =
            Boolean(trimmedVal) && trimmedVal !== sp.rawSpeaker;

          return (
            <div
              key={sp.rawSpeaker}
              className="rounded-xl bg-white border border-indigo-100 px-3 py-2.5 space-y-1.5 shadow-2xs"
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                  <span className="px-2 py-0.5 rounded-md bg-slate-800 text-white text-[11px] font-extrabold shrink-0">
                    화자 {sp.rawSpeaker}
                  </span>
                  <span className="text-[11px] font-bold text-slate-400 shrink-0">
                    ({sp.turnCount}구간)
                  </span>
                  {isMapped && (
                    <>
                      <span className="text-xs font-extrabold text-indigo-500">
                        →
                      </span>
                      <span className="px-2 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-700 text-[11px] font-extrabold">
                        ✓ {trimmedVal}
                      </span>
                    </>
                  )}
                </div>

                <div className="flex items-center gap-1.5 sm:min-w-[220px]">
                  <select
                    value={selectValue}
                    onChange={(e) =>
                      handleSelectChange(sp.rawSpeaker, e.target.value)
                    }
                    className="flex-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-800 outline-none focus:border-indigo-500"
                  >
                    <option value="">
                      참석자 선택 (현재: {sp.rawSpeaker})
                    </option>
                    {attendeeCandidates.length > 0 && (
                      <optgroup label="★ 이 회의 참석자">
                        {attendeeCandidates.map((att) => (
                          <option key={`att-${att.name}`} value={att.name}>
                            {att.label}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {otherHqCandidates.length > 0 && (
                      <optgroup label="본부 구성원 (선택 시 참석자 포함)">
                        {otherHqCandidates.map((m) => (
                          <option key={`mem-${m.name}`} value={m.name}>
                            {m.label}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    <option value={CUSTOM_OPTION_VALUE}>
                      ✏️ 외부 참석자 · 직접 입력...
                    </option>
                  </select>
                </div>
              </div>

              {isCustomActive && (
                <div className="flex items-center gap-1.5 pt-0.5">
                  <input
                    type="text"
                    value={currentVal}
                    onChange={(e) =>
                      handleCustomInput(sp.rawSpeaker, e.target.value)
                    }
                    placeholder="배정할 참석자 이름 직접 입력 (예: 김대표, 외부자문 박교수)"
                    className="flex-1 rounded-lg border border-indigo-300 bg-indigo-50/30 px-2.5 py-1.5 text-xs font-bold text-slate-800 outline-none focus:border-indigo-600"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setCustomModeBySpeaker((prev) => ({
                        ...prev,
                        [sp.rawSpeaker]: false,
                      }));
                      const next = { ...speakerMap };
                      delete next[sp.rawSpeaker];
                      onChangeSpeakerMap(next);
                    }}
                    className="px-2 py-1 text-[11px] font-bold text-slate-500 hover:text-slate-800"
                  >
                    취소
                  </button>
                </div>
              )}

              {sp.sampleTexts.length > 0 && (
                <div className="text-[11px] text-slate-500 bg-slate-50 rounded-lg px-2.5 py-1.5 leading-snug">
                  <span className="font-bold text-slate-400 mr-1">발언 예시:</span>
                  <span className="italic">
                    &ldquo;{sp.sampleTexts[0]}&rdquo;
                  </span>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {(onSaveToMeeting || onReanalyzeAiSummary) && (
        <div className="pt-1 flex flex-wrap items-center justify-end gap-2">
          {onReanalyzeAiSummary && (
            <button
              type="button"
              disabled={isReanalyzingAi || isSavingToMeeting || mappedCount === 0}
              onClick={() => void onReanalyzeAiSummary()}
              className="px-3 py-1.5 rounded-xl bg-white border border-indigo-300 text-indigo-700 hover:bg-indigo-50 text-xs font-extrabold disabled:opacity-45"
            >
              {isReanalyzingAi
                ? "⏳ 실명 기준 AI 요약 재생성 중..."
                : "✨ 배정된 실명으로 AI 요약도 다시 생성"}
            </button>
          )}
          {onSaveToMeeting && (
            <button
              type="button"
              disabled={isSavingToMeeting || isReanalyzingAi || mappedCount === 0}
              onClick={() => void onSaveToMeeting()}
              className="px-3.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-extrabold shadow-2xs disabled:opacity-45"
            >
              {isSavingToMeeting
                ? "저장 중..."
                : "💾 배정된 참석자 이름으로 즉시 저장"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
