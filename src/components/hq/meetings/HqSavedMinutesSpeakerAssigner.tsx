// src/components/hq/meetings/HqSavedMinutesSpeakerAssigner.tsx
"use client";

import React, { useMemo, useState } from "react";
import { useHqShell } from "@/components/hq/HqShellContext";
import { hqFetch } from "@/lib/hq/clientApi";
import {
  applySpeakerMapToSummaryNotes,
  extractSpeakerProfilesFromSummaryNotes,
  parseDialogueTurnsFromSummaryNotes,
  replaceLatestAiSummaryInNotes,
  resolveAssignedHqAttendeesFromSpeakerMap,
} from "@/lib/hq/meetingSpeakerMapper";
import { notifyHqMeetingsMutated } from "@/lib/hq/meetingsRealtime";
import type { HqMeetingAttendee, HqMeetingItem } from "@/lib/hq/types";
import { supabase } from "@/lib/supabase";
import HqSpeakerAssignPanel from "./HqSpeakerAssignPanel";

interface Props {
  summaryNotes: string;
  attendees: HqMeetingAttendee[];
  /** 서버에 즉시 저장할 대상 미팅 ID (미지정 시 onApplyLocal만 호출) */
  meetingId?: string;
  /** 폼 편집 모드에서 로컬 텍스트·참석자 상태를 갱신할 때 사용 */
  onApplyLocal?: (params: {
    nextSummaryNotes: string;
    mergedAttendees: HqMeetingAttendee[];
  }) => void;
  /** 서버 즉시 저장 완료 후 최신 미팅 배열 콜백 */
  onSavedMeetings?: (meetings: HqMeetingItem[]) => void;
  compact?: boolean;
}

export default function HqSavedMinutesSpeakerAssigner({
  summaryNotes,
  attendees,
  meetingId,
  onApplyLocal,
  onSavedMeetings,
  compact = false,
}: Props) {
  const { members, companySettings } = useHqShell();
  const [open, setOpen] = useState(false);
  const [speakerMap, setSpeakerMap] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [reanalyzing, setReanalyzing] = useState(false);

  const speakers = useMemo(
    () => extractSpeakerProfilesFromSummaryNotes(summaryNotes),
    [summaryNotes]
  );

  if (speakers.length === 0) return null;

  const persistOrApply = async (nextNotes: string) => {
    const mergedAttendees = resolveAssignedHqAttendeesFromSpeakerMap(
      speakerMap,
      members,
      attendees
    );

    if (onApplyLocal) {
      onApplyLocal({ nextSummaryNotes: nextNotes, mergedAttendees });
      setSpeakerMap({});
      setOpen(false);
      return;
    }

    if (!meetingId) return;

    const res = await hqFetch<{
      success: boolean;
      data: { meetings: HqMeetingItem[] };
    }>("/api/hq/meetings", {
      method: "POST",
      body: {
        action: "SAVE_SUMMARY_NOTES",
        id: meetingId,
        summary_notes: nextNotes,
        mode: "REPLACE",
        add_attendees: mergedAttendees,
      },
    });
    notifyHqMeetingsMutated();
    if (res.data?.meetings) {
      onSavedMeetings?.(res.data.meetings);
    }
    setSpeakerMap({});
    setOpen(false);
  };

  const handleApplyAndSave = async () => {
    const nextNotes = applySpeakerMapToSummaryNotes(summaryNotes, speakerMap);
    setSaving(true);
    try {
      await persistOrApply(nextNotes);
    } catch (err: unknown) {
      alert(
        err instanceof Error && err.message
          ? err.message
          : "화자 이름 저장에 실패했습니다."
      );
    } finally {
      setSaving(false);
    }
  };

  const handleReanalyzeAndSave = async () => {
    const mappedNotes = applySpeakerMapToSummaryNotes(summaryNotes, speakerMap);
    const turns = parseDialogueTurnsFromSummaryNotes(mappedNotes);
    if (turns.length === 0) return;

    setReanalyzing(true);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();

      const mergedAttendees = resolveAssignedHqAttendeesFromSpeakerMap(
        speakerMap,
        members,
        attendees
      );
      const allNames = Array.from(
        new Set([
          ...mergedAttendees.map((a) => a.name.trim()),
          ...Object.values(speakerMap).map((v) => v.trim()),
        ].filter(Boolean))
      ).join(", ");

      const aiRes = await fetch("/api/ai-minutes", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          ...(session?.access_token
            ? { Authorization: `Bearer ${session.access_token}` }
            : {}),
        },
        body: JSON.stringify({
          transcript: turns.map((t) => `${t.speaker}: ${t.text}`).join("\n"),
          attendees: allNames,
          scope: "hq",
        }),
      });
      const aiJson = await aiRes.json().catch(() => null);
      if (!aiRes.ok || !aiJson?.success || !aiJson?.data) {
        throw new Error(aiJson?.error || "AI 요약 재생성에 실패했습니다.");
      }

      const rebuiltNotes = replaceLatestAiSummaryInNotes(
        mappedNotes,
        aiJson.data
      );
      await persistOrApply(rebuiltNotes);
    } catch (err: unknown) {
      alert(
        err instanceof Error && err.message
          ? err.message
          : "AI 요약 재생성 중 오류가 발생했습니다."
      );
    } finally {
      setReanalyzing(false);
    }
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-end">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className={`px-2.5 py-1 rounded-lg border font-extrabold transition-colors flex items-center gap-1 ${
            compact ? "text-[11.5px]" : "text-xs"
          } ${
            open
              ? "bg-indigo-600 text-white border-indigo-600"
              : "bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border-indigo-200"
          }`}
        >
          <span>👥</span>
          <span>
            {open
              ? "화자 배정 닫기"
              : `화자 → 참석자 배정 (${speakers.length}명)`}
          </span>
        </button>
      </div>

      {open && (
        <HqSpeakerAssignPanel
          speakers={speakers}
          speakerMap={speakerMap}
          onChangeSpeakerMap={setSpeakerMap}
          meetingAttendees={attendees}
          allMembers={members}
          orgNodes={companySettings?.extra_settings?.org_chart_nodes}
          onReanalyzeAiSummary={handleReanalyzeAndSave}
          isReanalyzingAi={reanalyzing}
          onSaveToMeeting={handleApplyAndSave}
          isSavingToMeeting={saving}
          compact={compact}
        />
      )}
    </div>
  );
}
