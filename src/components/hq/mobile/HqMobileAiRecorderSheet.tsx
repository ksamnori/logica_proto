// src/components/hq/mobile/HqMobileAiRecorderSheet.tsx
"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useHqShell } from "@/components/hq/HqShellContext";
import HqSpeakerAssignPanel from "@/components/hq/meetings/HqSpeakerAssignPanel";
import { hqFetch } from "@/lib/hq/clientApi";
import {
  applySpeakerMapToAiResult,
  applySpeakerMapToTurns,
  extractSpeakerProfilesFromTurns,
  resolveAssignedHqAttendeesFromSpeakerMap,
} from "@/lib/hq/meetingSpeakerMapper";
import { notifyHqMeetingsMutated } from "@/lib/hq/meetingsRealtime";
import type { HqMeetingAttendee, HqMeetingItem } from "@/lib/hq/types";
import {
  acquireMixedMeetingAudioSession,
  createOptimalSpeechRecorder,
  inferAudioExtFromBlob,
  requestRecordingWakeLock,
  runMeetingAudioPipelineClient,
  sampleAnalyserWaveBars,
  type MixedMeetingAudioSession,
} from "@/lib/asyncJobClient";
import {
  deleteMeetingAudioBackup,
  listMeetingAudioBackups,
  saveMeetingAudioBackup,
  triggerAudioBlobDownload,
  type MeetingAudioBackupRecord,
} from "@/lib/meetingAudioBackupStore";
import { supabase } from "@/lib/supabase";

interface Props {
  targetMeeting?: HqMeetingItem | null;
  onClose: () => void;
  onSaved: (updatedMeetings?: HqMeetingItem[]) => void;
}

interface SttTurn {
  speaker: string;
  text: string;
}

interface AiMinutesResult {
  summary: string;
  decisions?: string[];
  tasks?: { assignee: string; task_type: string; description: string }[];
}

const IDLE_WAVE = Array<number>(16).fill(10);

function getErrMsg(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export default function HqMobileAiRecorderSheet({
  targetMeeting,
  onClose,
  onSaved,
}: Props) {
  const { me, members, companySettings } = useHqShell();

  const [isRecording, setIsRecording] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [recordingTime, setRecordingTime] = useState(0);
  const [isRequestingMic, setIsRequestingMic] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analyzeStage, setAnalyzeStage] = useState(
    "화자 분리 및 회의 핵심 내용을 요약하고 있습니다..."
  );
  const [saving, setSaving] = useState(false);
  const [uiError, setUiError] = useState("");
  const [newMeetingTitle, setNewMeetingTitle] = useState("");

  const [waveData, setWaveData] = useState<number[]>(IDLE_WAVE);
  const [sttTranscript, setSttTranscript] = useState<SttTurn[]>([]);
  const [aiResult, setAiResult] = useState<AiMinutesResult | null>(null);
  const [speakerMap, setSpeakerMap] = useState<Record<string, string>>({});
  const [reanalyzingAi, setReanalyzingAi] = useState(false);
  const [transcriptOpen, setTranscriptOpen] = useState(false);

  const speakerProfiles = useMemo(
    () => extractSpeakerProfilesFromTurns(sttTranscript),
    [sttTranscript]
  );
  const mappedTranscript = useMemo(
    () => applySpeakerMapToTurns(sttTranscript, speakerMap),
    [sttTranscript, speakerMap]
  );
  const mappedAiResult = useMemo(
    () => applySpeakerMapToAiResult(aiResult, speakerMap),
    [aiResult, speakerMap]
  );

  // 로컬 원본 보존 상태 (에러 시에도 재시도/다운로드 가능)
  const [lastAudioBlob, setLastAudioBlob] = useState<Blob | null>(null);
  const [lastAudioName, setLastAudioName] = useState<string | null>(null);
  const [lastAudioExt, setLastAudioExt] = useState<string>("m4a");
  const [lastBackupId, setLastBackupId] = useState<string | null>(null);
  const [audioPreviewUrl, setAudioPreviewUrl] = useState<string | null>(null);
  const [savedBackups, setSavedBackups] = useState<MeetingAudioBackupRecord[]>(
    []
  );
  const [backupsOpen, setBackupsOpen] = useState(false);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioSessionRef = useRef<MixedMeetingAudioSession | null>(null);
  const recordedMimeRef = useRef<string>("audio/mp4");
  const recordedExtRef = useRef<string>("m4a");
  const recordingTimeRef = useRef<number>(0);
  const audioChunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const releaseWakeLockRef = useRef<(() => void) | null>(null);
  const isRecordingRef = useRef(false);
  const unmountedRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const refreshBackups = useCallback(async () => {
    const list = await listMeetingAudioBackups("hq");
    if (!unmountedRef.current) {
      setSavedBackups(list);
    }
  }, []);

  useEffect(() => {
    void refreshBackups();
  }, [refreshBackups]);

  useEffect(() => {
    if (!lastAudioBlob) {
      setAudioPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(lastAudioBlob);
    setAudioPreviewUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [lastAudioBlob]);

  const releaseResources = () => {
    if (releaseWakeLockRef.current) {
      releaseWakeLockRef.current();
      releaseWakeLockRef.current = null;
    }
    if (audioSessionRef.current) {
      audioSessionRef.current.cleanup();
      audioSessionRef.current = null;
    }
  };

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      isRecordingRef.current = false;
      if (
        mediaRecorderRef.current &&
        mediaRecorderRef.current.state !== "inactive"
      ) {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      releaseResources();
    };
  }, []);

  useEffect(() => {
    if (!isRecording || isPaused) {
      if (timerRef.current) clearInterval(timerRef.current);
      if (!isRecording) setWaveData(IDLE_WAVE);
      return;
    }
    timerRef.current = setInterval(() => {
      setRecordingTime((prev) => {
        const next = prev + 1;
        recordingTimeRef.current = next;
        return next;
      });
    }, 1000);

    const waveTimer = setInterval(() => {
      const analyser = audioSessionRef.current?.analyser || null;
      if (analyser) {
        setWaveData(sampleAnalyserWaveBars(analyser, 16));
      } else {
        setWaveData(
          Array(16)
            .fill(0)
            .map(() => 10 + Math.random() * 34)
        );
      }
    }, 120);

    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      clearInterval(waveTimer);
    };
  }, [isRecording, isPaused]);

  const formatTime = (sec: number) => {
    const m = Math.floor(sec / 60)
      .toString()
      .padStart(2, "0");
    const s = (sec % 60).toString().padStart(2, "0");
    return `${m}:${s}`;
  };

  const processAudio = async (audioBlob: Blob, fileNameHint?: string | null) => {
    setIsAnalyzing(true);
    setAnalyzeStage("녹음 파일 호환 변환 및 음성 인식 준비 중...");
    setUiError("");
    setTranscriptOpen(false);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();

      const attendeeStr = targetMeeting
        ? targetMeeting.attendees.map((a) => a.name).join(", ")
        : me?.name || "";

      const outcome = await runMeetingAudioPipelineClient<
        SttTurn,
        AiMinutesResult
      >({
        supabaseClient: supabase,
        audioBlob,
        fileNameHint,
        attendees: attendeeStr,
        scope: "hq",
        accessToken: session?.access_token || null,
        onSegmentsReady: (segs) => {
          if (!unmountedRef.current) setSttTranscript(segs);
        },
        onStage: (label) => {
          if (!unmountedRef.current && label) setAnalyzeStage(label);
        },
      });

      if (unmountedRef.current) return;

      if (outcome.emptyAudio) {
        setUiError(
          "음성이 인식되지 않았습니다. 아래 보관된 녹음을 들어보거나 다시 분석을 시도해 주세요."
        );
        return;
      }

      if (outcome.aiResult) {
        setAiResult(outcome.aiResult);
      }
    } catch (err: unknown) {
      if (!unmountedRef.current) {
        setUiError(getErrMsg(err, "녹음 분석 중 오류가 발생했습니다."));
      }
    } finally {
      if (!unmountedRef.current) {
        setIsAnalyzing(false);
      }
    }
  };

  const startRecording = async () => {
    setUiError("");
    setIsRequestingMic(true);
    try {
      const session = await acquireMixedMeetingAudioSession({
        includeSystemAudio: false,
        timeoutMs: 10_000,
      });
      audioSessionRef.current = session;

      const { recorder, mimeType, fileExt } = createOptimalSpeechRecorder(
        session.stream
      );
      mediaRecorderRef.current = recorder;
      recordedMimeRef.current = mimeType;
      recordedExtRef.current = fileExt;
      audioChunksRef.current = [];
      recordingTimeRef.current = 0;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          audioChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        const durationSec = recordingTimeRef.current;
        releaseResources();
        const blob = new Blob(audioChunksRef.current, {
          type: recordedMimeRef.current || "audio/mp4",
        });

        if (blob.size > 0) {
          // 1) 서버 전송 전 기기(IndexedDB)에 즉시 원본 백업 (유실 원천 차단)
          const saved = await saveMeetingAudioBackup({
            scope: "hq",
            targetMeetingId: targetMeeting?.id || null,
            targetMeetingTitle: targetMeeting?.title || null,
            durationSec,
            mimeType: blob.type || recordedMimeRef.current,
            fileExt: recordedExtRef.current,
            blob,
          });

          if (unmountedRef.current) return;

          setLastAudioBlob(blob);
          setLastAudioName(`mobile_recording.${recordedExtRef.current}`);
          setLastAudioExt(recordedExtRef.current);
          setLastBackupId(saved?.id || null);
          void refreshBackups();

          await processAudio(
            blob,
            `mobile_recording.${recordedExtRef.current}`
          );
        } else if (!unmountedRef.current) {
          setUiError(
            "녹음된 오디오 데이터가 비어 있습니다. 잠시 더 녹음한 뒤 종료해 주세요."
          );
        }
      };

      recorder.start(1000);
      releaseWakeLockRef.current = await requestRecordingWakeLock();

      isRecordingRef.current = true;
      setIsPaused(false);
      setIsRecording(true);
      setRecordingTime(0);
      setAiResult(null);
      setSttTranscript([]);
      setSpeakerMap({});
    } catch (err: unknown) {
      releaseResources();
      const msg = err instanceof Error ? err.message : "";
      if (msg === "MIC_TIMEOUT") {
        setUiError(
          "마이크 연결 시간이 초과되었습니다. 브라우저·앱의 마이크 권한 허용 여부를 확인해 주세요."
        );
      } else if (msg.includes("지원하지 않습니다")) {
        setUiError(msg);
      } else {
        setUiError(
          "마이크 권한이 거부되었거나 오디오 장치를 찾을 수 없습니다. 기기 설정에서 마이크 권한을 허용해 주세요."
        );
      }
    } finally {
      setIsRequestingMic(false);
    }
  };

  const togglePauseRecording = () => {
    const rec = mediaRecorderRef.current;
    if (!rec) return;
    try {
      if (rec.state === "recording" && typeof rec.pause === "function") {
        rec.pause();
        setIsPaused(true);
      } else if (rec.state === "paused" && typeof rec.resume === "function") {
        rec.resume();
        setIsPaused(false);
      }
    } catch {
      // ignore
    }
  };

  const stopRecording = () => {
    isRecordingRef.current = false;
    setIsPaused(false);
    const rec = mediaRecorderRef.current;
    if (rec && rec.state !== "inactive") {
      try {
        if (rec.state === "recording" || rec.state === "paused") {
          rec.requestData();
        }
        rec.stop();
      } catch {
        releaseResources();
      }
    } else {
      releaseResources();
    }
    setIsRecording(false);
  };

  const handleFilePicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const { ext } = inferAudioExtFromBlob(file, file.name);
    setAiResult(null);
    setSttTranscript([]);
    setSpeakerMap({});
    setLastAudioBlob(file);
    setLastAudioName(file.name);
    setLastAudioExt(ext);

    const saved = await saveMeetingAudioBackup({
      scope: "hq",
      targetMeetingId: targetMeeting?.id || null,
      targetMeetingTitle: targetMeeting?.title || file.name,
      durationSec: 0,
      mimeType: file.type || "audio/mp4",
      fileExt: ext,
      blob: file,
    });
    setLastBackupId(saved?.id || null);
    void refreshBackups();

    await processAudio(file, file.name);
  };

  const handleRestoreBackup = async (rec: MeetingAudioBackupRecord) => {
    setBackupsOpen(false);
    setAiResult(null);
    setSttTranscript([]);
    setSpeakerMap({});
    setLastAudioBlob(rec.blob);
    setLastAudioName(`backup_${rec.id}.${rec.fileExt}`);
    setLastAudioExt(rec.fileExt);
    setLastBackupId(rec.id);
    await processAudio(rec.blob, `backup_${rec.id}.${rec.fileExt}`);
  };

  const handleReanalyzeAiWithSpeakers = async () => {
    if (mappedTranscript.length === 0) return;
    setReanalyzingAi(true);
    setUiError("");
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();

      const baseAttendees = targetMeeting
        ? targetMeeting.attendees.map((a) => a.name)
        : me?.name
          ? [me.name]
          : [];
      const assignedNames = Object.values(speakerMap)
        .map((s) => s.trim())
        .filter(Boolean);
      const mergedAttendeeNames = Array.from(
        new Set([...baseAttendees, ...assignedNames])
      ).join(", ");

      const res = await fetch("/api/ai-minutes", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          ...(session?.access_token
            ? { Authorization: `Bearer ${session.access_token}` }
            : {}),
        },
        body: JSON.stringify({
          transcript: mappedTranscript
            .map((t) => `${t.speaker}: ${t.text}`)
            .join("\n"),
          attendees: mergedAttendeeNames,
          scope: "hq",
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.data) {
        throw new Error(json?.error || "AI 요약 재생성에 실패했습니다.");
      }
      setAiResult(json.data);
    } catch (err: unknown) {
      setUiError(getErrMsg(err, "AI 요약 재생성 중 오류가 발생했습니다."));
    } finally {
      setReanalyzingAi(false);
    }
  };

  const handleSaveToHqMeeting = async (allowWithoutAi = false) => {
    if (
      !mappedAiResult &&
      mappedTranscript.length === 0 &&
      !allowWithoutAi
    ) {
      return;
    }

    const now = new Date();
    const stamp = now.toLocaleString("ko-KR", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });

    const formattedNotes = mappedAiResult
      ? [
          `[🎙️ AI 음성 회의록 요약 · ${stamp}]`,
          `■ 핵심 요약`,
          mappedAiResult.summary,
          mappedAiResult.decisions && mappedAiResult.decisions.length > 0
            ? `\n■ 결정·합의 사항\n${mappedAiResult.decisions
                .map((d) => `- ${d}`)
                .join("\n")}`
            : "",
          mappedAiResult.tasks && mappedAiResult.tasks.length > 0
            ? `\n■ 후속 액션 아이템\n${mappedAiResult.tasks
                .map((t) => `- [${t.assignee}] ${t.description}`)
                .join("\n")}`
            : "",
          mappedTranscript.length > 0
            ? `\n■ 화자 분리 대화록\n${mappedTranscript
                .map((t) => `${t.speaker}: ${t.text}`)
                .join("\n")}`
            : "",
        ]
          .filter(Boolean)
          .join("\n")
      : mappedTranscript.length > 0
        ? `[🎙️ 화자 분리 회의 대화록 · ${stamp}]\n■ 화자 분리 대화록\n${mappedTranscript
            .map((t) => `${t.speaker}: ${t.text}`)
            .join("\n")}`
        : `[🎙️ 현장 음성 녹음 기록 · ${stamp}]\n- 음성 분석 전 임시 회의록으로 먼저 등록되었습니다. (녹음 원본은 기기 다운로드 파일 또는 백업 보관함에서 재분석 가능)`;

    setSaving(true);
    try {
      const seedAttendees: HqMeetingAttendee[] = me
        ? [
            {
              member_id: me.instructor_id,
              name: me.name,
              department: me.department,
              rsvp: "ATTENDING",
              responded: true,
            },
          ]
        : [];
      const resolvedAttendees = resolveAssignedHqAttendeesFromSpeakerMap(
        speakerMap,
        members,
        targetMeeting ? targetMeeting.attendees : seedAttendees
      );

      if (targetMeeting) {
        const res = await hqFetch<{
          success: boolean;
          data: { meetings: HqMeetingItem[] };
        }>("/api/hq/meetings", {
          method: "POST",
          body: {
            action: "SAVE_SUMMARY_NOTES",
            id: targetMeeting.id,
            summary_notes: formattedNotes,
            mode: "APPEND",
            add_attendees: resolvedAttendees,
          },
        });
        notifyHqMeetingsMutated();
        onSaved(res.data?.meetings);
      } else {
        const fallbackTitle =
          newMeetingTitle.trim() ||
          `${now.getMonth() + 1}월 ${now.getDate()}일 본부 AI 녹음 회의록`;
        const ymd = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(
          2,
          "0"
        )}-${String(now.getDate()).padStart(2, "0")}`;
        const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(
          now.getMinutes()
        ).padStart(2, "0")}`;

        const res = await hqFetch<{
          success: boolean;
          data: { meetings: HqMeetingItem[] };
        }>("/api/hq/meetings", {
          method: "POST",
          body: {
            action: "SAVE",
            title: fallbackTitle,
            has_schedule: true,
            start_at: `${ymd}T${hhmm}:00+09:00`,
            end_at: null,
            location_or_url: "모바일 현장 녹음",
            attendees: resolvedAttendees,
            agenda: mappedAiResult?.summary || "현장 음성 녹음 회의",
            summary_notes: formattedNotes,
          },
        });
        notifyHqMeetingsMutated();
        onSaved(res.data?.meetings);
      }

      // 정상 저장 완료된 경우에만 임시 백업 정리 (임시 보관만 한 경우는 백업 유지)
      if (mappedAiResult && lastBackupId) {
        await deleteMeetingAudioBackup(lastBackupId);
      }
      onClose();
    } catch (err: unknown) {
      alert(getErrMsg(err, "회의록 저장 중 오류가 발생했습니다."));
    } finally {
      setSaving(false);
    }
  };

  const activeBars = isRecording && !isPaused ? waveData : IDLE_WAVE;

  return (
    <div className="fixed inset-0 z-[55] bg-slate-900/70 backdrop-blur-xs flex flex-col justify-end">
      <div className="bg-white rounded-t-3xl max-h-[92dvh] flex flex-col overflow-hidden shadow-2xl">
        <div className="bg-slate-900 text-white px-4 py-3.5 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[19.5px]">🎙️</span>
            <div className="min-w-0">
              <h3 className="text-[15px] font-extrabold truncate">
                {targetMeeting
                  ? `${targetMeeting.title}`
                  : "새 회의 AI 음성 녹음"}
              </h3>
              <p className="text-[11.5px] text-slate-300">
                자동 기기 백업 · 화자 분리 STT · 핵심 결정사항 요약
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              if (isRecording) {
                if (
                  !confirm(
                    "현재 녹음 중입니다. 녹음을 종료하고 창을 닫으시겠습니까?"
                  )
                ) {
                  return;
                }
                stopRecording();
              }
              onClose();
            }}
            className="w-8 h-8 rounded-full bg-white/15 text-white font-extrabold text-[15px] flex items-center justify-center shrink-0"
          >
            ✕
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-3.5">
          {/* 미저장 녹음 백업 복구 배너 */}
          {!isRecording && savedBackups.length > 0 && (
            <div className="rounded-2xl border border-amber-200 bg-amber-50/80 p-3 space-y-2">
              <button
                type="button"
                onClick={() => setBackupsOpen((v) => !v)}
                className="w-full flex items-center justify-between text-left"
              >
                <span className="text-[12.5px] font-extrabold text-amber-900">
                  🛟 기기에 자동 백업된 미저장 녹음 ({savedBackups.length}건)
                </span>
                <span className="text-[11.5px] font-bold text-amber-700">
                  {backupsOpen ? "접기 ▲" : "열기 ▼"}
                </span>
              </button>
              {backupsOpen && (
                <div className="space-y-1.5 pt-1 border-t border-amber-200/70">
                  {savedBackups.map((b) => (
                    <div
                      key={b.id}
                      className="rounded-xl bg-white border border-amber-200 px-2.5 py-2 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <div className="text-[12px] font-extrabold text-slate-800 truncate">
                          {b.targetMeetingTitle || "회의 녹음 백업"}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {new Date(b.createdAt).toLocaleString("ko-KR", {
                            month: "2-digit",
                            day: "2-digit",
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                          {b.durationSec > 0
                            ? ` · ${formatTime(b.durationSec)}`
                            : ""}
                          {` · ${formatBytes(b.sizeBytes)}`}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={isAnalyzing}
                          onClick={() => void handleRestoreBackup(b)}
                          className="px-2 py-1 rounded-lg bg-brand text-white text-[11px] font-extrabold disabled:opacity-50"
                        >
                          분석
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            triggerAudioBlobDownload(
                              b.blob,
                              b.targetMeetingTitle || "회의녹음",
                              b.fileExt
                            )
                          }
                          className="px-2 py-1 rounded-lg bg-slate-100 text-slate-700 text-[11px] font-bold"
                        >
                          저장
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            await deleteMeetingAudioBackup(b.id);
                            void refreshBackups();
                          }}
                          className="px-1.5 py-1 rounded-lg text-slate-400 hover:text-rose-600 text-[11px] font-bold"
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 녹음 상태 박스 */}
          <div className="rounded-2xl bg-slate-50 border border-slate-200 p-5 flex flex-col items-center text-center space-y-3">
            {isRecording ? (
              <>
                <div className="flex items-center gap-2">
                  <span className="relative flex h-3.5 w-3.5">
                    {!isPaused && (
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75" />
                    )}
                    <span
                      className={`relative inline-flex rounded-full h-3.5 w-3.5 ${
                        isPaused ? "bg-amber-500" : "bg-rose-600"
                      }`}
                    />
                  </span>
                  <span
                    className={`text-[19.5px] font-extrabold tracking-wider ${
                      isPaused ? "text-amber-600" : "text-rose-600"
                    }`}
                  >
                    {formatTime(recordingTime)}
                    {isPaused ? " (일시정지)" : ""}
                  </span>
                </div>
                <div className="flex items-end justify-center gap-1.5 h-12 w-full">
                  {activeBars.map((h, i) => (
                    <div
                      key={i}
                      className={`w-2 rounded-full transition-all duration-100 ${
                        isPaused ? "bg-amber-400" : "bg-rose-500"
                      }`}
                      style={{ height: `${h}px` }}
                    />
                  ))}
                </div>
                <p className="text-[12.5px] font-bold text-slate-500">
                  녹음 종료 즉시 기기에 자동 백업된 뒤 AI 분석이 진행됩니다
                </p>
              </>
            ) : (
              <>
                <div className="w-12 h-12 rounded-2xl bg-rose-50 text-rose-600 flex items-center justify-center text-2xl">
                  🎙️
                </div>
                <p className="text-[13px] font-bold text-slate-600 leading-relaxed">
                  녹음 시작을 누르거나 기기에 저장된 음성 파일을 불러오세요.
                  <br />
                  네트워크·변환 오류가 나더라도 녹음 원본은 기기에 안전하게 보존됩니다.
                </p>
              </>
            )}

            {!isRecording ? (
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  disabled={isAnalyzing || isRequestingMic}
                  onClick={startRecording}
                  className="px-5 py-3 rounded-full bg-rose-600 text-white font-extrabold text-[13.5px] shadow-sm disabled:opacity-50"
                >
                  {isRequestingMic
                    ? "마이크 연결 중..."
                    : lastAudioBlob
                      ? "● 새로 녹음하기"
                      : "● 회의 녹음 시작"}
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="audio/*,video/mp4,video/webm,.m4a,.mp3,.wav,.ogg,.aac,.flac,.webm,.3gp,.amr"
                  onChange={handleFilePicked}
                  className="hidden"
                />
                <button
                  type="button"
                  disabled={isAnalyzing || isRequestingMic}
                  onClick={() => fileInputRef.current?.click()}
                  className="px-4 py-3 rounded-full bg-white border border-slate-300 text-slate-700 font-extrabold text-[12.5px] shadow-2xs disabled:opacity-50"
                >
                  📂 음성파일 선택
                </button>
              </div>
            ) : (
              <div className="flex items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={togglePauseRecording}
                  className="px-4 py-3 rounded-full bg-white border border-slate-300 text-slate-800 font-extrabold text-[13px]"
                >
                  {isPaused ? "▶ 이어녹음" : "⏸ 일시정지"}
                </button>
                <button
                  type="button"
                  onClick={stopRecording}
                  className="px-5 py-3 rounded-full bg-slate-900 text-white font-extrabold text-[13.5px] shadow-sm"
                >
                  ■ 녹음 완료 · AI 분석
                </button>
              </div>
            )}
          </div>

          {/* 방금 녹음된 원본 미리듣기 + 기기 다운로드 + 재분석 컨트롤 */}
          {!isRecording && lastAudioBlob && (
            <div className="rounded-2xl bg-emerald-50/70 border border-emerald-200 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-extrabold text-emerald-900">
                  ✅ 녹음 원본 안전 보관됨 ({formatBytes(lastAudioBlob.size)})
                </span>
                <div className="flex items-center gap-1.5">
                  {!isAnalyzing && (
                    <button
                      type="button"
                      onClick={() =>
                        void processAudio(lastAudioBlob, lastAudioName)
                      }
                      className="px-2.5 py-1 rounded-lg bg-brand text-white text-[11.5px] font-extrabold"
                    >
                      🔄 다시 AI 분석
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      triggerAudioBlobDownload(
                        lastAudioBlob,
                        targetMeeting?.title || newMeetingTitle || "회의녹음",
                        lastAudioExt
                      )
                    }
                    className="px-2.5 py-1 rounded-lg bg-white border border-emerald-300 text-emerald-800 text-[11.5px] font-extrabold"
                  >
                    💾 파일 다운로드
                  </button>
                </div>
              </div>
              {audioPreviewUrl && (
                <audio
                  controls
                  src={audioPreviewUrl}
                  className="w-full h-9"
                />
              )}
            </div>
          )}

          {uiError && (
            <div className="rounded-xl bg-rose-50 border border-rose-200 px-3.5 py-3 space-y-2 text-[13px] font-bold text-rose-700">
              <div>⚠️ {uiError}</div>
              {lastAudioBlob && !aiResult && !isAnalyzing && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() =>
                      void processAudio(lastAudioBlob, lastAudioName)
                    }
                    className="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-[12px] font-extrabold"
                  >
                    🔄 AI 분석 다시 시도
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSaveToHqMeeting(true)}
                    className="px-3 py-1.5 rounded-lg bg-white border border-rose-300 text-rose-700 text-[12px] font-extrabold"
                  >
                    📝 임시 회의록 먼저 생성해 두기
                  </button>
                </div>
              )}
            </div>
          )}

          {isAnalyzing && (
            <div className="rounded-2xl bg-blue-50 border border-blue-200 p-6 text-center space-y-2">
              <div className="w-7 h-7 mx-auto rounded-full border-3 border-blue-200 border-t-brand animate-spin" />
              <p className="text-[13.5px] font-extrabold text-brand">
                {analyzeStage}
              </p>
            </div>
          )}

          {/* AI 분석 결과 또는 화자 분리 대화록 */}
          {(mappedAiResult || mappedTranscript.length > 0) && (
            <div className="space-y-3">
              {!targetMeeting && (
                <div className="space-y-1">
                  <label className="text-[12.5px] font-bold text-slate-600">
                    저장할 본부 미팅 제목
                  </label>
                  <input
                    type="text"
                    value={newMeetingTitle}
                    onChange={(e) => setNewMeetingTitle(e.target.value)}
                    placeholder="미입력 시 오늘 날짜 제목으로 자동 저장"
                    className="w-full rounded-xl border border-slate-200 px-3 py-2 text-[13.5px] font-semibold outline-none focus:border-brand"
                  />
                </div>
              )}

              {speakerProfiles.length > 0 && (
                <HqSpeakerAssignPanel
                  speakers={speakerProfiles}
                  speakerMap={speakerMap}
                  onChangeSpeakerMap={setSpeakerMap}
                  meetingAttendees={targetMeeting?.attendees || []}
                  allMembers={members}
                  orgNodes={companySettings?.extra_settings?.org_chart_nodes}
                  onReanalyzeAiSummary={handleReanalyzeAiWithSpeakers}
                  isReanalyzingAi={reanalyzingAi}
                />
              )}

              {mappedAiResult && (
                <>
                  <div className="rounded-2xl bg-blue-50/70 border border-blue-200 p-3.5 space-y-1.5">
                    <h4 className="text-[13.5px] font-extrabold text-blue-900">
                      📋 회의 요약
                    </h4>
                    <p className="text-[13.5px] text-slate-700 leading-relaxed font-medium">
                      {mappedAiResult.summary}
                    </p>
                  </div>

                  {mappedAiResult.decisions &&
                    mappedAiResult.decisions.length > 0 && (
                      <div className="rounded-2xl bg-emerald-50/70 border border-emerald-200 p-3.5 space-y-1.5">
                        <h4 className="text-[13.5px] font-extrabold text-emerald-900">
                          🎯 결정 · 합의 사항
                        </h4>
                        <ul className="space-y-1 text-[13.5px] text-slate-700 font-medium">
                          {mappedAiResult.decisions.map((d, i) => (
                            <li key={i}>• {d}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                  {mappedAiResult.tasks && mappedAiResult.tasks.length > 0 && (
                    <div className="rounded-2xl bg-amber-50/70 border border-amber-200 p-3.5 space-y-1.5">
                      <h4 className="text-[13.5px] font-extrabold text-amber-900">
                        📌 후속 액션 아이템 ({mappedAiResult.tasks.length}건)
                      </h4>
                      <ul className="space-y-1.5 text-[13px] text-slate-700 font-medium">
                        {mappedAiResult.tasks.map((t, i) => (
                          <li key={i}>
                            <span className="inline-block px-1.5 py-0.5 rounded bg-amber-200/70 text-amber-900 text-[11px] font-extrabold mr-1.5">
                              {t.assignee}
                            </span>
                            {t.description}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}

              {mappedTranscript.length > 0 && (
                <div className="rounded-2xl bg-white border border-slate-200 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setTranscriptOpen((v) => !v)}
                    aria-expanded={transcriptOpen}
                    className="w-full px-3.5 py-3 flex items-center justify-between gap-2 text-left hover:bg-slate-50 transition-colors"
                  >
                    <span className="text-[13.5px] font-extrabold text-slate-700">
                      🗣️ 화자 분리 대화 기록 ({mappedTranscript.length}구간)
                    </span>
                    <span className="shrink-0 px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 text-[11.5px] font-extrabold">
                      {transcriptOpen ? "접기 ▲" : "펼치기 ▼"}
                    </span>
                  </button>
                  {transcriptOpen && (
                    <div className="border-t border-slate-100 px-3.5 py-3 bg-slate-50/40 max-h-56 overflow-y-auto space-y-2">
                      {mappedTranscript.map((turn, idx) => (
                        <div key={idx} className="text-[13.5px]">
                          <span className="inline-block px-1.5 py-0.5 rounded bg-slate-100 font-extrabold text-slate-700 text-[11.5px] mr-1.5">
                            {turn.speaker}
                          </span>
                          <span className="text-slate-600">{turn.text}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {(mappedAiResult || mappedTranscript.length > 0) && (
          <div className="border-t border-slate-200 p-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] shrink-0">
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveToHqMeeting(false)}
              className="w-full py-3.5 rounded-xl bg-brand text-white font-extrabold text-[15px] shadow-md disabled:opacity-50"
            >
              {saving
                ? "본부 회의록에 저장 중..."
                : targetMeeting
                  ? "💾 이 미팅 회의록에 저장하기"
                  : "💾 새 본부 회의록으로 저장하기"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
