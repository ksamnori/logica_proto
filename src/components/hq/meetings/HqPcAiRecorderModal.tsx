// src/components/hq/meetings/HqPcAiRecorderModal.tsx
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

interface AudioDeviceOption {
  deviceId: string;
  label: string;
}

interface SttTurn {
  speaker: string;
  text: string;
}

interface AiMinutesResult {
  summary: string;
  decisions?: string[];
  tasks?: {
    assignee: string;
    task_type: string;
    description: string;
    deadline?: string | null;
  }[];
}

interface Props {
  initialTargetMeeting?: HqMeetingItem | null;
  availableMeetings?: HqMeetingItem[];
  /** 미팅 작성/수정 모달 내부에서 호출된 경우 폼 텍스트에 즉시 반영 */
  onApplyToForm?: (params: {
    formattedNotes: string;
    shortSummary: string;
    extraAttendees?: HqMeetingAttendee[];
  }) => void;
  onSaved?: (updatedMeetings: HqMeetingItem[]) => void;
  onClose: () => void;
}

const IDLE_BARS = Array<number>(24).fill(10);

function formatTime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60)
    .toString()
    .padStart(2, "0");
  const s = (sec % 60).toString().padStart(2, "0");
  return h > 0 ? `${h}:${m}:${s}` : `${m}:${s}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function getErrMsg(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/** 스피커 테스트용 짧은 2화음 차임벨 WAV 생성 */
function createTestChimeWavBlob(): Blob {
  const sampleRate = 24000;
  const durationSec = 0.55;
  const numSamples = Math.floor(sampleRate * durationSec);
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    const freq = t < 0.24 ? 523.25 : 659.25; // C5 -> E5
    const env = Math.exp(-((t % 0.24) * 9)) * 0.35;
    const sample = Math.sin(2 * Math.PI * freq * t) * env;
    view.setInt16(
      offset,
      sample < 0 ? sample * 0x8000 : sample * 0x7fff,
      true
    );
    offset += 2;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

export default function HqPcAiRecorderModal({
  initialTargetMeeting,
  availableMeetings = [],
  onApplyToForm,
  onSaved,
  onClose,
}: Props) {
  const { me, members, companySettings } = useHqShell();

  const selectableMeetings = useMemo(
    () => availableMeetings.filter((m) => !m.minutes_restricted),
    [availableMeetings]
  );

  // 대상 미팅 선택 ("__NEW__" 이면 새 회의록 생성)
  const [selectedMeetingId, setSelectedMeetingId] = useState<string>(
    initialTargetMeeting && !initialTargetMeeting.minutes_restricted
      ? initialTargetMeeting.id
      : "__NEW__"
  );
  const [newMeetingTitle, setNewMeetingTitle] = useState<string>("");

  // 오디오 입출력 장치 상태
  const [micDevices, setMicDevices] = useState<AudioDeviceOption[]>([]);
  const [speakerDevices, setSpeakerDevices] = useState<AudioDeviceOption[]>([]);
  const [selectedMicId, setSelectedMicId] = useState<string>("default");
  const [selectedSpeakerId, setSelectedSpeakerId] = useState<string>("default");
  const [includeSystemAudio, setIncludeSystemAudio] = useState<boolean>(false);
  const [testingSpeaker, setTestingSpeaker] = useState<boolean>(false);
  const [refreshingDevices, setRefreshingDevices] = useState<boolean>(false);

  // 녹음 및 AI 분석 상태
  const [isRecording, setIsRecording] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [recordingTime, setRecordingTime] = useState(0);
  const [isRequestingMic, setIsRequestingMic] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [analyzeStage, setAnalyzeStage] = useState("");
  const [analyzeProgress, setAnalyzeProgress] = useState(0);
  const [saving, setSaving] = useState(false);
  const [uiError, setUiError] = useState("");
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  const [waveData, setWaveData] = useState<number[]>(IDLE_BARS);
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

  // 로컬 백업 및 미리듣기 상태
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
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const unmountedRef = useRef(false);

  const targetMeeting =
    selectedMeetingId === "__NEW__"
      ? null
      : initialTargetMeeting?.id === selectedMeetingId
        ? initialTargetMeeting
        : availableMeetings.find((m) => m.id === selectedMeetingId) || null;

  const refreshBackups = useCallback(async () => {
    const list = await listMeetingAudioBackups("hq");
    if (!unmountedRef.current) {
      setSavedBackups(list);
    }
  }, []);

  const loadAudioDevices = useCallback(async (requestPermission = false) => {
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.enumerateDevices !== "function"
    ) {
      return;
    }

    if (requestPermission) {
      setRefreshingDevices(true);
      try {
        const tempStream = await navigator.mediaDevices.getUserMedia({
          audio: true,
        });
        tempStream.getTracks().forEach((t) => t.stop());
      } catch {
        // 권한 거부 시에도 가능한 목록만 조회
      } finally {
        if (!unmountedRef.current) setRefreshingDevices(false);
      }
    }

    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (unmountedRef.current) return;

      const mics: AudioDeviceOption[] = [];
      const speakers: AudioDeviceOption[] = [];
      let micIdx = 1;
      let spkIdx = 1;

      for (const d of devices) {
        if (d.kind === "audioinput") {
          mics.push({
            deviceId: d.deviceId || `mic_${micIdx}`,
            label:
              d.label ||
              `마이크 / 스피커폰 입력 ${micIdx} (권한 허용 시 이름 표시)`,
          });
          micIdx += 1;
        } else if (d.kind === "audiooutput") {
          speakers.push({
            deviceId: d.deviceId || `spk_${spkIdx}`,
            label:
              d.label ||
              `스피커 출력 장치 ${spkIdx} (권한 허용 시 이름 표시)`,
          });
          spkIdx += 1;
        }
      }

      setMicDevices(mics);
      setSpeakerDevices(speakers);

      setSelectedMicId((prev) =>
        mics.some((m) => m.deviceId === prev)
          ? prev
          : mics[0]?.deviceId || "default"
      );
      setSelectedSpeakerId((prev) =>
        speakers.some((s) => s.deviceId === prev)
          ? prev
          : speakers[0]?.deviceId || "default"
      );
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    void loadAudioDevices(false);
    void refreshBackups();

    const mediaDevices =
      typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    const onDeviceChange = () => {
      void loadAudioDevices(false);
    };
    mediaDevices?.addEventListener?.("devicechange", onDeviceChange);

    return () => {
      unmountedRef.current = true;
      mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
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
      if (releaseWakeLockRef.current) {
        releaseWakeLockRef.current();
        releaseWakeLockRef.current = null;
      }
      if (audioSessionRef.current) {
        audioSessionRef.current.cleanup();
        audioSessionRef.current = null;
      }
    };
  }, [loadAudioDevices, refreshBackups]);

  useEffect(() => {
    if (!lastAudioBlob) {
      setAudioPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(lastAudioBlob);
    setAudioPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [lastAudioBlob]);

  // 미리듣기 오디오 엘리먼트를 선택한 PC 외장 스피커(sinkId)로 라우팅
  useEffect(() => {
    const el = previewAudioRef.current as
      | (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> })
      | null;
    if (
      el &&
      typeof el.setSinkId === "function" &&
      selectedSpeakerId &&
      selectedSpeakerId !== "default"
    ) {
      void el.setSinkId(selectedSpeakerId).catch(() => {});
    }
  }, [selectedSpeakerId, audioPreviewUrl]);

  useEffect(() => {
    if (!isRecording || isPaused) {
      if (timerRef.current) clearInterval(timerRef.current);
      if (!isRecording) setWaveData(IDLE_BARS);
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
      setWaveData(sampleAnalyserWaveBars(analyser, 24));
    }, 100);

    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
      clearInterval(waveTimer);
    };
  }, [isRecording, isPaused]);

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

  const handleTestSpeaker = async () => {
    setTestingSpeaker(true);
    setUiError("");
    try {
      const wavBlob = createTestChimeWavBlob();
      const url = URL.createObjectURL(wavBlob);
      const audio = new Audio(url) as HTMLAudioElement & {
        setSinkId?: (id: string) => Promise<void>;
      };
      if (
        typeof audio.setSinkId === "function" &&
        selectedSpeakerId &&
        selectedSpeakerId !== "default"
      ) {
        await audio.setSinkId(selectedSpeakerId).catch(() => {});
      }
      await audio.play();
      setTimeout(() => {
        URL.revokeObjectURL(url);
        if (!unmountedRef.current) setTestingSpeaker(false);
      }, 700);
    } catch {
      setTestingSpeaker(false);
      setUiError(
        "스피커 테스트음을 재생하지 못했습니다. PC 사운드 출력 연결 및 볼륨을 확인해 주세요."
      );
    }
  };

  const processAudio = async (audioBlob: Blob, fileNameHint?: string | null) => {
    setIsAnalyzing(true);
    setAnalyzeProgress(5);
    setAnalyzeStage("녹음 음성을 표준 호환 포맷으로 변환 중...");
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
        onStage: (label, pct) => {
          if (!unmountedRef.current) {
            if (label) setAnalyzeStage(label);
            if (typeof pct === "number") setAnalyzeProgress(pct);
          }
        },
      });

      if (unmountedRef.current) return;

      if (outcome.emptyAudio) {
        setUiError(
          "음성이 인식되지 않았습니다. 연결된 스피커폰/마이크 입력 장치가 올바른지 확인하고 아래 보관된 녹음을 들어보세요."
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
        micDeviceId: selectedMicId,
        includeSystemAudio,
        timeoutMs: 15_000,
      });
      audioSessionRef.current = session;

      // 권한 획득 직후 실제 장치 라벨 갱신
      void loadAudioDevices(false);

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
          const saved = await saveMeetingAudioBackup({
            scope: "hq",
            targetMeetingId: targetMeeting?.id || null,
            targetMeetingTitle:
              targetMeeting?.title || newMeetingTitle.trim() || "PC 회의 녹음",
            durationSec,
            mimeType: blob.type || recordedMimeRef.current,
            fileExt: recordedExtRef.current,
            blob,
          });

          if (unmountedRef.current) return;

          const recName = `pc_meeting_record.${recordedExtRef.current}`;
          setLastAudioBlob(blob);
          setLastAudioName(recName);
          setLastAudioExt(recordedExtRef.current);
          setLastBackupId(saved?.id || null);
          void refreshBackups();

          await processAudio(blob, recName);
        } else if (!unmountedRef.current) {
          setUiError(
            "녹음된 오디오 데이터가 비어 있습니다. 마이크 입력 상태를 확인해 주세요."
          );
        }
      };

      // 화면/시스템 오디오 공유 중지 버튼을 눌렀을 때 자동 녹음 완료 처리
      for (const raw of session.rawStreams) {
        for (const track of raw.getTracks()) {
          track.onended = () => {
            if (
              mediaRecorderRef.current &&
              mediaRecorderRef.current.state !== "inactive"
            ) {
              stopRecording();
            }
          };
        }
      }

      recorder.start(1000);
      releaseWakeLockRef.current = await requestRecordingWakeLock();

      setIsPaused(false);
      setIsRecording(true);
      setRecordingTime(0);
      setAiResult(null);
      setSttTranscript([]);
      setSpeakerMap({});
    } catch (err: unknown) {
      releaseResources();
      const msg = err instanceof Error ? err.message : "";
      if (msg === "SYSTEM_AUDIO_CANCELLED") {
        setUiError(
          "PC 스피커 소리 공유가 취소되었습니다. 스피커폰/마이크만 녹음하려면 [PC 스피커 출력음 동시 녹음] 체크를 해제해 주세요."
        );
      } else if (msg === "MIC_TIMEOUT") {
        setUiError(
          "오디오 장치 연결 시간이 초과되었습니다. 연결된 스피커폰·마이크 전원과 브라우저 권한을 확인해 주세요."
        );
      } else if (msg) {
        setUiError(msg);
      } else {
        setUiError(
          "마이크 권한이 거부되었거나 선택한 오디오 장치를 열 수 없습니다."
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

  const ingestUploadedFile = async (file: File) => {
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

  const handleFileInput = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    await ingestUploadedFile(file);
  };

  const handleDropFile = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingFile(false);
    if (isRecording || isAnalyzing) return;
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    await ingestUploadedFile(file);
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
    if (
      rec.targetMeetingId &&
      selectableMeetings.some((m) => m.id === rec.targetMeetingId)
    ) {
      setSelectedMeetingId(rec.targetMeetingId);
    }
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

  const buildFormattedNotes = (): string => {
    const now = new Date();
    const stamp = now.toLocaleString("ko-KR", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });

    if (!mappedAiResult) {
      if (mappedTranscript.length > 0) {
        return `[🎙️ PC 화자 분리 회의 대화록 · ${stamp}]\n■ 화자 분리 대화록\n${mappedTranscript
          .map((t) => `${t.speaker}: ${t.text}`)
          .join("\n")}`;
      }
      return `[🎙️ PC 회의 음성 녹음 · ${stamp}]\n- 음성 분석 전 임시 회의록으로 등록되었습니다.`;
    }

    return [
      `[🎙️ PC AI 음성 회의록 요약 · ${stamp}]`,
      `■ 핵심 요약`,
      mappedAiResult.summary,
      mappedAiResult.decisions && mappedAiResult.decisions.length > 0
        ? `\n■ 결정·합의 사항\n${mappedAiResult.decisions
            .map((d) => `- ${d}`)
            .join("\n")}`
        : "",
      mappedAiResult.tasks && mappedAiResult.tasks.length > 0
        ? `\n■ 후속 액션 아이템\n${mappedAiResult.tasks
            .map(
              (t) =>
                `- [${t.assignee}] ${t.description}${
                  t.deadline ? ` (기한: ${t.deadline})` : ""
                }`
            )
            .join("\n")}`
        : "",
      mappedTranscript.length > 0
        ? `\n■ 화자 분리 대화록\n${mappedTranscript
            .map((t) => `${t.speaker}: ${t.text}`)
            .join("\n")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n");
  };

  const handleApplyToOpenForm = async () => {
    if (!onApplyToForm || (!mappedAiResult && mappedTranscript.length === 0)) {
      return;
    }
    const extraAttendees = resolveAssignedHqAttendeesFromSpeakerMap(
      speakerMap,
      members,
      targetMeeting?.attendees || []
    );
    onApplyToForm({
      formattedNotes: buildFormattedNotes(),
      shortSummary: mappedAiResult?.summary || "PC 음성 녹음 회의록",
      extraAttendees,
    });
    if (mappedAiResult && lastBackupId) {
      await deleteMeetingAudioBackup(lastBackupId);
    }
    onClose();
  };

  const handleSaveDirectly = async (allowWithoutAi = false) => {
    if (
      !mappedAiResult &&
      mappedTranscript.length === 0 &&
      !allowWithoutAi
    ) {
      return;
    }
    const now = new Date();
    const formattedNotes = buildFormattedNotes();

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
        const list = res.data?.meetings || [];
        notifyHqMeetingsMutated();
        onSaved?.(list);
      } else {
        const fallbackTitle =
          newMeetingTitle.trim() ||
          `${now.getMonth() + 1}월 ${now.getDate()}일 본부 PC 녹음 회의록`;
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
            location_or_url: includeSystemAudio
              ? "PC 화상회의 녹음"
              : "본사 회의실 (PC 녹음)",
            attendees: resolvedAttendees,
            agenda: mappedAiResult?.summary || "PC 음성 녹음 회의",
            summary_notes: formattedNotes,
          },
        });
        const list = res.data?.meetings || [];
        notifyHqMeetingsMutated();
        onSaved?.(list);
      }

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

  const activeBars = isRecording && !isPaused ? waveData : IDLE_BARS;

  return (
    <div className="fixed inset-0 z-[65] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white w-full max-w-5xl max-h-[92vh] rounded-3xl border border-slate-200 shadow-2xl flex flex-col overflow-hidden">
        {/* 상단 헤더 */}
        <div className="bg-slate-900 text-white px-6 py-4 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-9 h-9 rounded-xl bg-rose-500/20 border border-rose-400/30 flex items-center justify-center text-lg">
              🎙️
            </span>
            <div className="min-w-0">
              <h2 className="text-[15.5px] font-extrabold truncate">
                {targetMeeting
                  ? `PC 회의 녹음 · [${targetMeeting.title}]`
                  : "PC 실시간 회의 녹음 · 외장 스피커/마이크 스튜디오"}
              </h2>
              <p className="text-xs text-slate-300">
                회의용 스피커폰·마이크 장치 선택 · PC 스피커 출력음 동시 녹음 · Clova 화자 분리 및 AI 요약
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              if (isRecording) {
                if (
                  !confirm(
                    "현재 녹음이 진행 중입니다. 녹음을 중단하고 창을 닫으시겠습니까?"
                  )
                ) {
                  return;
                }
                stopRecording();
              }
              onClose();
            }}
            className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 text-white font-bold flex items-center justify-center"
          >
            ✕
          </button>
        </div>

        {/* 본문 2단 레이아웃 */}
        <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 overflow-hidden bg-slate-50">
          {/* 좌측: 오디오 장치 설정 + 녹음 컨트롤 + 대화록 */}
          <div className="lg:col-span-7 p-5 overflow-y-auto space-y-4 border-b lg:border-b-0 lg:border-r border-slate-200">
            {/* 미저장 자동 백업 복구 배너 */}
            {!isRecording && savedBackups.length > 0 && (
              <div className="rounded-2xl border border-amber-200 bg-amber-50/90 p-3 space-y-2">
                <button
                  type="button"
                  onClick={() => setBackupsOpen((v) => !v)}
                  className="w-full flex items-center justify-between text-left"
                >
                  <span className="text-xs font-extrabold text-amber-900">
                    🛟 이 PC에 자동 백업된 미저장 녹음 ({savedBackups.length}건)
                  </span>
                  <span className="text-[11px] font-bold text-amber-700">
                    {backupsOpen ? "접기 ▲" : "목록 보기 ▼"}
                  </span>
                </button>
                {backupsOpen && (
                  <div className="space-y-1.5 pt-1.5 border-t border-amber-200/70">
                    {savedBackups.map((b) => (
                      <div
                        key={b.id}
                        className="rounded-xl bg-white border border-amber-200 px-3 py-2 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-extrabold text-slate-800 truncate">
                            {b.targetMeetingTitle || "PC 회의 녹음 백업"}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {new Date(b.createdAt).toLocaleString("ko-KR")}
                            {b.durationSec > 0
                              ? ` · ${formatTime(b.durationSec)}`
                              : ""}
                            {` · ${formatBytes(b.sizeBytes)}`}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={isAnalyzing}
                            onClick={() => void handleRestoreBackup(b)}
                            className="px-2.5 py-1 rounded-lg bg-brand text-white text-[11px] font-extrabold disabled:opacity-50"
                          >
                            다시 분석
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              triggerAudioBlobDownload(
                                b.blob,
                                b.targetMeetingTitle || "PC회의녹음",
                                b.fileExt
                              )
                            }
                            className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold"
                          >
                            파일 저장
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              await deleteMeetingAudioBackup(b.id);
                              void refreshBackups();
                            }}
                            className="px-1.5 py-1 text-slate-400 hover:text-rose-600 text-xs font-bold"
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

            {/* 연결할 미팅 선택 */}
            {!onApplyToForm && (
              <div className="rounded-2xl bg-white border border-slate-200 p-3.5 space-y-2">
                <label className="block text-xs font-extrabold text-slate-700">
                  📌 회의록을 저장할 대상 미팅
                </label>
                <select
                  disabled={isRecording}
                  value={selectedMeetingId}
                  onChange={(e) => setSelectedMeetingId(e.target.value)}
                  className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs font-bold text-slate-800 bg-white outline-none focus:border-brand"
                >
                  <option value="__NEW__">
                    ✨ 새 본부 미팅 회의록으로 자동 생성하기
                  </option>
                  {selectableMeetings.map((m) => (
                    <option key={m.id} value={m.id}>
                      📋 {m.title}
                      {m.start_at ? ` (${m.start_at.slice(0, 10)})` : " (일정 없음)"}
                    </option>
                  ))}
                </select>
                {selectedMeetingId === "__NEW__" && (
                  <input
                    type="text"
                    value={newMeetingTitle}
                    onChange={(e) => setNewMeetingTitle(e.target.value)}
                    placeholder="새 미팅 제목 입력 (비워두면 오늘 날짜로 자동 생성)"
                    className="w-full rounded-xl border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-800 outline-none focus:border-brand"
                  />
                )}
              </div>
            )}

            {/* PC 스피커 · 스피커폰 · 마이크 설정 카드 */}
            <div className="rounded-2xl bg-white border border-slate-200 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-extrabold text-slate-800 flex items-center gap-1.5">
                  <span>🔊</span>
                  <span>PC 연결 스피커 · 스피커폰 · 마이크 설정</span>
                </div>
                <button
                  type="button"
                  disabled={isRecording || refreshingDevices}
                  onClick={() => void loadAudioDevices(true)}
                  className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-[11px] font-bold text-slate-700 disabled:opacity-50"
                >
                  {refreshingDevices ? "인식 중..." : "🔌 연결 장치 새로고침"}
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-[11px] font-bold text-slate-500 mb-1">
                    🎤 입력 마이크 / 회의용 스피커폰
                  </label>
                  <select
                    disabled={isRecording}
                    value={selectedMicId}
                    onChange={(e) => setSelectedMicId(e.target.value)}
                    className="w-full rounded-xl border border-slate-300 px-2.5 py-2 text-xs font-semibold text-slate-800 bg-white outline-none focus:border-brand"
                  >
                    {micDevices.length === 0 ? (
                      <option value="default">시스템 기본 마이크</option>
                    ) : (
                      micDevices.map((m) => (
                        <option key={m.deviceId} value={m.deviceId}>
                          {m.label}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] font-bold text-slate-500">
                      🔊 출력 스피커 (연결 확인·재생용)
                    </label>
                    <button
                      type="button"
                      disabled={testingSpeaker}
                      onClick={() => void handleTestSpeaker()}
                      className="text-[11px] font-extrabold text-blue-600 hover:text-blue-800"
                    >
                      {testingSpeaker ? "재생 중..." : "🔔 스피커 테스트음"}
                    </button>
                  </div>
                  <select
                    disabled={isRecording}
                    value={selectedSpeakerId}
                    onChange={(e) => setSelectedSpeakerId(e.target.value)}
                    className="w-full rounded-xl border border-slate-300 px-2.5 py-2 text-xs font-semibold text-slate-800 bg-white outline-none focus:border-brand"
                  >
                    {speakerDevices.length === 0 ? (
                      <option value="default">시스템 기본 스피커</option>
                    ) : (
                      speakerDevices.map((s) => (
                        <option key={s.deviceId} value={s.deviceId}>
                          {s.label}
                        </option>
                      ))
                    )}
                  </select>
                </div>
              </div>

              {/* PC 스피커 출력음(화상회의) 동시 녹음 스위치 */}
              <label
                className={`flex items-start gap-2.5 p-2.5 rounded-xl border cursor-pointer transition-colors ${
                  includeSystemAudio
                    ? "bg-indigo-50/80 border-indigo-300"
                    : "bg-slate-50 border-slate-200 hover:bg-slate-100/70"
                }`}
              >
                <input
                  type="checkbox"
                  disabled={isRecording}
                  checked={includeSystemAudio}
                  onChange={(e) => setIncludeSystemAudio(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300"
                />
                <div className="text-[11.5px] leading-snug">
                  <div className="font-extrabold text-slate-800">
                    💻 PC 스피커에서 나오는 소리(Zoom · Meet 화상회의 상대방 음성)도 함께 녹음하기
                  </div>
                  <div className="text-slate-500 font-medium mt-0.5">
                    {includeSystemAudio
                      ? "녹음 시작 시 뜨는 공유 창에서 [전체 화면] 또는 [회의 탭]을 고르고 하단 [시스템 오디오 공유 / 탭 오디오 공유]를 꼭 켜주세요."
                      : "대면 회의(USB·블루투스 회의용 스피커폰 사용 포함)는 체크하지 않아도 선택한 마이크로 참석자 전원의 음성이 녹음됩니다."}
                  </div>
                </div>
              </label>
            </div>

            {/* 실시간 녹음 & 파일 드롭존 */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                if (!isRecording && !isAnalyzing) setIsDraggingFile(true);
              }}
              onDragLeave={() => setIsDraggingFile(false)}
              onDrop={(e) => void handleDropFile(e)}
              className={`rounded-2xl border-2 p-5 flex flex-col items-center text-center space-y-3 transition-colors ${
                isDraggingFile
                  ? "border-brand bg-blue-50/60"
                  : isRecording
                    ? "border-rose-300 bg-white shadow-sm"
                    : "border-dashed border-slate-300 bg-white"
              }`}
            >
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
                      className={`text-xl font-extrabold tracking-wider ${
                        isPaused ? "text-amber-600" : "text-rose-600"
                      }`}
                    >
                      {formatTime(recordingTime)}
                      {isPaused ? " · 일시정지됨" : ""}
                    </span>
                    {audioSessionRef.current?.hasSystemAudio && (
                      <span className="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-700 text-[10.5px] font-extrabold">
                        마이크 + PC 스피커 동시 녹음 중
                      </span>
                    )}
                  </div>

                  {/* 실제 마이크/스피커 실시간 음량 레벨 미터 */}
                  <div className="flex items-end justify-center gap-1 h-14 w-full max-w-md">
                    {activeBars.map((h, idx) => (
                      <div
                        key={idx}
                        className={`w-2 rounded-full transition-all duration-75 ${
                          isPaused ? "bg-amber-400" : "bg-rose-500"
                        }`}
                        style={{ height: `${h}px` }}
                      />
                    ))}
                  </div>
                  <p className="text-xs font-semibold text-slate-500">
                    말씀하실 때 막대 그래프가 움직이면 연결된 스피커폰·마이크가 정상 수음 중입니다.
                  </p>

                  <div className="flex items-center gap-2.5 pt-1">
                    <button
                      type="button"
                      onClick={togglePauseRecording}
                      className="px-4 py-2.5 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-extrabold"
                    >
                      {isPaused ? "▶ 이어서 녹음" : "⏸ 일시정지"}
                    </button>
                    <button
                      type="button"
                      onClick={stopRecording}
                      className="px-6 py-2.5 rounded-full bg-slate-900 hover:bg-slate-800 text-white text-xs font-extrabold shadow-sm"
                    >
                      ■ 녹음 완료 및 AI 회의록 생성
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="w-11 h-11 rounded-2xl bg-rose-50 text-rose-600 flex items-center justify-center text-2xl">
                    🎙️
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs font-extrabold text-slate-800">
                      실시간 회의 녹음을 시작하거나 녹음된 음성 파일을 이곳에 끌어다 놓으세요
                    </p>
                    <p className="text-[11px] font-medium text-slate-500">
                      지원 포맷: WAV, M4A, MP3, MP4, WebM, OGG, AAC, FLAC, 3GP · 녹음 종료 즉시 PC에 자동 백업
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                    <button
                      type="button"
                      disabled={isAnalyzing || isRequestingMic}
                      onClick={() => void startRecording()}
                      className="px-5 py-2.5 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold shadow-sm disabled:opacity-50"
                    >
                      {isRequestingMic
                        ? "오디오 장치 연결 중..."
                        : lastAudioBlob
                          ? "● 새로 녹음 시작"
                          : "● 실시간 녹음 시작"}
                    </button>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="audio/*,video/mp4,video/webm,.m4a,.mp3,.wav,.ogg,.aac,.flac,.webm,.3gp,.amr"
                      onChange={(e) => void handleFileInput(e)}
                      className="hidden"
                    />
                    <button
                      type="button"
                      disabled={isAnalyzing || isRequestingMic}
                      onClick={() => fileInputRef.current?.click()}
                      className="px-4 py-2.5 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-extrabold disabled:opacity-50"
                    >
                      📂 녹음 파일 업로드
                    </button>
                  </div>
                </>
              )}
            </div>

            {/* 방금 녹음/업로드한 오디오 미리듣기 & 원본 다운로드 */}
            {!isRecording && lastAudioBlob && (
              <div className="rounded-2xl bg-emerald-50/70 border border-emerald-200 p-3.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-extrabold text-emerald-900">
                    ✅ 녹음 원본 안전 보관됨 ({formatBytes(lastAudioBlob.size)})
                  </span>
                  <div className="flex items-center gap-1.5">
                    {!isAnalyzing && (
                      <button
                        type="button"
                        onClick={() =>
                          void processAudio(lastAudioBlob, lastAudioName)
                        }
                        className="px-2.5 py-1 rounded-lg bg-brand text-white text-[11px] font-extrabold"
                      >
                        🔄 다시 AI 분석
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        triggerAudioBlobDownload(
                          lastAudioBlob,
                          targetMeeting?.title || newMeetingTitle || "PC회의녹음",
                          lastAudioExt
                        )
                      }
                      className="px-2.5 py-1 rounded-lg bg-white border border-emerald-300 text-emerald-800 text-[11px] font-extrabold"
                    >
                      💾 내 PC에 파일 저장
                    </button>
                  </div>
                </div>
                {audioPreviewUrl && (
                  <audio
                    ref={previewAudioRef}
                    controls
                    src={audioPreviewUrl}
                    className="w-full h-9"
                  />
                )}
              </div>
            )}

            {uiError && (
              <div className="rounded-2xl bg-rose-50 border border-rose-200 p-3.5 space-y-2 text-xs font-bold text-rose-700">
                <div>⚠️ {uiError}</div>
                {lastAudioBlob && !aiResult && !isAnalyzing && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() =>
                        void processAudio(lastAudioBlob, lastAudioName)
                      }
                      className="px-3 py-1.5 rounded-lg bg-rose-600 text-white text-[11.5px] font-extrabold"
                    >
                      🔄 AI 분석 다시 시도
                    </button>
                    {!onApplyToForm && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void handleSaveDirectly(true)}
                        className="px-3 py-1.5 rounded-lg bg-white border border-rose-300 text-rose-700 text-[11.5px] font-extrabold"
                      >
                        📝 임시 회의록 먼저 저장해 두기
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {isAnalyzing && (
              <div className="rounded-2xl bg-blue-50 border border-blue-200 p-4 space-y-2">
                <div className="flex items-center justify-between text-xs font-extrabold text-brand">
                  <span className="flex items-center gap-2">
                    <span className="inline-block w-4 h-4 rounded-full border-2 border-blue-200 border-t-brand animate-spin" />
                    {analyzeStage || "음성 분석 중..."}
                  </span>
                  <span>{Math.max(5, Math.min(99, analyzeProgress))}%</span>
                </div>
                <div className="w-full h-2 rounded-full bg-blue-100 overflow-hidden">
                  <div
                    className="h-full bg-brand transition-all duration-300"
                    style={{
                      width: `${Math.max(5, Math.min(99, analyzeProgress))}%`,
                    }}
                  />
                </div>
              </div>
            )}
          </div>

          {/* 우측: AI 요약 · 결정사항 · 액션아이템 · 화자 분리 대화록 */}
          <div className="lg:col-span-5 bg-white p-5 flex flex-col overflow-hidden">
            <div className="flex items-center justify-between pb-3 border-b border-slate-100 shrink-0">
              <h3 className="text-sm font-extrabold text-slate-900">
                ✨ AI 회의록 요약 · 화자 분리 결과
              </h3>
              {sttTranscript.length > 0 && (
                <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 text-[11px] font-bold">
                  대화 {sttTranscript.length}구간
                </span>
              )}
            </div>

            <div className="flex-1 overflow-y-auto py-4 space-y-4">
              {!mappedAiResult && mappedTranscript.length === 0 ? (
                <div className="h-full min-h-[220px] flex flex-col items-center justify-center text-center px-4 text-slate-400 space-y-2">
                  <span className="text-3xl">📝</span>
                  <p className="text-xs font-bold text-slate-500">
                    녹음을 마치고 분석이 완료되면
                    <br />
                    핵심 요약 · 결정 사항 · 후속 업무 · 참석자별 대화록이 이곳에 생성됩니다.
                  </p>
                </div>
              ) : (
                <>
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
                      compact
                    />
                  )}

                  {mappedAiResult && (
                    <>
                      <div className="rounded-2xl bg-blue-50/70 border border-blue-200 p-3.5 space-y-1.5">
                        <h4 className="text-xs font-extrabold text-blue-900">
                          📋 핵심 요약
                        </h4>
                        <p className="text-xs text-slate-700 leading-relaxed font-semibold">
                          {mappedAiResult.summary}
                        </p>
                      </div>

                      {mappedAiResult.decisions &&
                        mappedAiResult.decisions.length > 0 && (
                          <div className="rounded-2xl bg-emerald-50/70 border border-emerald-200 p-3.5 space-y-1.5">
                            <h4 className="text-xs font-extrabold text-emerald-900">
                              🎯 결정 · 합의 사항
                            </h4>
                            <ul className="space-y-1 text-xs text-slate-700 font-semibold">
                              {mappedAiResult.decisions.map((d, i) => (
                                <li key={i}>• {d}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                      {mappedAiResult.tasks &&
                        mappedAiResult.tasks.length > 0 && (
                          <div className="rounded-2xl bg-amber-50/70 border border-amber-200 p-3.5 space-y-1.5">
                            <h4 className="text-xs font-extrabold text-amber-900">
                              📌 후속 실행 과제 ({mappedAiResult.tasks.length}건)
                            </h4>
                            <ul className="space-y-1.5 text-xs text-slate-700 font-semibold">
                              {mappedAiResult.tasks.map((t, i) => (
                                <li key={i}>
                                  <span className="inline-block px-1.5 py-0.5 rounded bg-amber-200/70 text-amber-900 text-[10.5px] font-extrabold mr-1.5">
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
                    <div className="rounded-2xl border border-slate-200 bg-white overflow-hidden">
                      <button
                        type="button"
                        onClick={() => setTranscriptOpen((v) => !v)}
                        aria-expanded={transcriptOpen}
                        className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-slate-50 transition-colors"
                      >
                        <span className="text-xs font-extrabold text-slate-700">
                          🗣️ 화자 분리 대화 기록 ({mappedTranscript.length}구간)
                        </span>
                        <span className="shrink-0 px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 text-[11px] font-extrabold">
                          {transcriptOpen ? "접기 ▲" : "펼치기 ▼"}
                        </span>
                      </button>
                      {transcriptOpen && (
                        <div className="border-t border-slate-100 px-3.5 py-3 bg-slate-50/40 max-h-60 overflow-y-auto space-y-2">
                          {mappedTranscript.map((turn, idx) => (
                            <div key={idx} className="text-xs leading-relaxed">
                              <span className="inline-block px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-extrabold text-[10.5px] mr-1.5">
                                {turn.speaker}
                              </span>
                              <span className="text-slate-700">{turn.text}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* 우측 하단 저장 액션 */}
            <div className="pt-3 border-t border-slate-200 flex items-center justify-end gap-2 shrink-0">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2.5 rounded-xl border border-slate-300 text-slate-700 hover:bg-slate-50 text-xs font-bold"
              >
                닫기
              </button>
              {onApplyToForm ? (
                <button
                  type="button"
                  disabled={!mappedAiResult && mappedTranscript.length === 0}
                  onClick={() => void handleApplyToOpenForm()}
                  className="px-5 py-2.5 rounded-xl bg-[#16a34a] hover:bg-[#15803d] text-white text-xs font-extrabold shadow-xs disabled:opacity-40"
                >
                  ✨ 현재 회의록 입력창에 반영하기
                </button>
              ) : (
                <button
                  type="button"
                  disabled={
                    (!mappedAiResult && mappedTranscript.length === 0) || saving
                  }
                  onClick={() => void handleSaveDirectly(false)}
                  className="px-5 py-2.5 rounded-xl bg-[#16a34a] hover:bg-[#15803d] text-white text-xs font-extrabold shadow-xs disabled:opacity-40"
                >
                  {saving
                    ? "저장 중..."
                    : targetMeeting
                      ? "💾 선택한 미팅 회의록에 저장"
                      : "💾 새 본부 미팅 회의록으로 저장"}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
