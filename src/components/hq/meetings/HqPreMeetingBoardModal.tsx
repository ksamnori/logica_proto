// src/components/hq/meetings/HqPreMeetingBoardModal.tsx
"use client";

import React, { useEffect, useMemo, useState } from "react";
import { useHqShell } from "@/components/hq/HqShellContext";
import { hqFetch } from "@/lib/hq/clientApi";
import { notifyHqMeetingsMutated } from "@/lib/hq/meetingsRealtime";
import { resolveHiddenOrgNodeInfo } from "@/lib/hq/messengerOrgFilter";
import { resolveMemberDisplayPosition } from "@/lib/hq/orgTreeHelper";
import {
  buildDefaultPreMeetingColumns,
  canMemberEditPreMeetingColumn,
  formatIntegratedMeetingMinutesText,
  getAvailablePreMeetingDeptOptions,
  PRE_MEETING_DEFAULT_TEMPLATE,
  resolvePreMeetingColumnWriterInfo,
} from "@/lib/hq/preMeetingHelper";
import type {
  HqMeetingItem,
  HqPreMeetingColLayout,
  HqPreMeetingDeptColumn,
} from "@/lib/hq/types";
import HqFormattedSummaryNotesView from "./HqFormattedSummaryNotesView";
import HqSavedMinutesSpeakerAssigner from "./HqSavedMinutesSpeakerAssigner";

interface Props {
  meeting: HqMeetingItem;
  onUpdatedMeetings: (meetings: HqMeetingItem[]) => void;
  onOpenAiRecorder: (meeting: HqMeetingItem) => void;
  onOpenScheduleEdit?: (meeting: HqMeetingItem) => void;
  onClose: () => void;
}

const ACCENT_TOP_BORDERS = [
  "border-t-blue-500",
  "border-t-emerald-500",
  "border-t-violet-500",
  "border-t-amber-500",
  "border-t-rose-500",
  "border-t-cyan-500",
  "border-t-indigo-500",
  "border-t-teal-500",
];

function formatShortTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("ko-KR", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function HqPreMeetingBoardModal({
  meeting,
  onUpdatedMeetings,
  onOpenAiRecorder,
  onOpenScheduleEdit,
  onClose,
}: Props) {
  const { me, members, companySettings, isHqAdmin, isHrManager } = useHqShell();
  const orgNodes = companySettings?.extra_settings?.org_chart_nodes || null;

  const isOrganizer = Boolean(
    me &&
      (meeting.organizer_id === me.instructor_id ||
        meeting.organizer_name === me.name)
  );
  const canConfigureBoard = Boolean(
    isOrganizer ||
      isHqAdmin ||
      isHrManager ||
      me?.rank_code === "CEO" ||
      me?.rank_code === "SUPER_ADMIN" ||
      (me?.rank_level ?? 0) >= 5
  );

  // 화면 표시 옵션 (전체화면 / 큰 글씨 / 단 수)
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [largeFont, setLargeFont] = useState(false);
  const [colLayout, setColLayout] = useState<HqPreMeetingColLayout>(
    meeting.pre_meeting_col_layout ?? 0
  );

  // 부서 단 설정 패널 상태
  const [configOpen, setConfigOpen] = useState(false);
  const [configDraftCols, setConfigDraftCols] = useState<
    HqPreMeetingDeptColumn[]
  >([]);
  const [customDeptInput, setCustomDeptInput] = useState("");
  const [savingConfig, setSavingConfig] = useState(false);

  // 각 부서 단 로컬 편집 버퍼 (내가 수정 중인 단만 로컬 우선, 나머지는 실시간 원격 동기화)
  const [draftByDeptId, setDraftByDeptId] = useState<Record<string, string>>({});
  const [dirtyDeptIds, setDirtyDeptIds] = useState<Record<string, boolean>>({});
  const [savingDeptId, setSavingDeptId] = useState<string | null>(null);
  const [justSavedDeptId, setJustSavedDeptId] = useState<string | null>(null);

  // 하단 결합된 AI 회의록 요약 편집 상태
  const [editingAiNotes, setEditingAiNotes] = useState(false);
  const [aiNotesDraft, setAiNotesDraft] = useState(meeting.summary_notes || "");
  const [savingAiNotes, setSavingAiNotes] = useState(false);
  const [copiedToast, setCopiedToast] = useState(false);

  useEffect(() => {
    setColLayout(meeting.pre_meeting_col_layout ?? 0);
  }, [meeting.id, meeting.pre_meeting_col_layout]);

  useEffect(() => {
    if (!editingAiNotes) {
      setAiNotesDraft(meeting.summary_notes || "");
    }
  }, [meeting.summary_notes, editingAiNotes]);

  const columns = useMemo(
    () =>
      [...(meeting.pre_meeting_columns || [])].sort(
        (a, b) => (a.order ?? 0) - (b.order ?? 0)
      ),
    [meeting.pre_meeting_columns]
  );

  // 원격에서 타 부서장이 저장했을 때 내가 편집 중이지 않은 단은 실시간 반영
  useEffect(() => {
    setDraftByDeptId((prev) => {
      const next = { ...prev };
      columns.forEach((col) => {
        if (!dirtyDeptIds[col.dept_id]) {
          next[col.dept_id] = col.content || "";
        }
      });
      return next;
    });
  }, [columns, dirtyDeptIds]);

  const deptOptions = useMemo(
    () => getAvailablePreMeetingDeptOptions(orgNodes, members),
    [orgNodes, members]
  );

  const visibleSelectableMembers = useMemo(() => {
    const { hiddenOrgNames } = resolveHiddenOrgNodeInfo(orgNodes);
    return members
      .filter(
        (m) =>
          m.work_status === "재직" &&
          !m.is_ghost &&
          m.rank_code !== "SUPER_ADMIN" &&
          !hiddenOrgNames.has((m.department || "").trim())
      )
      .sort((a, b) => a.name.localeCompare(b.name, "ko"));
  }, [members, orgNodes]);

  const openConfigDrawer = () => {
    setConfigDraftCols(
      columns.length > 0
        ? columns.map((c, idx) => ({ ...c, order: idx }))
        : buildDefaultPreMeetingColumns(orgNodes, members)
    );
    setConfigOpen(true);
  };

  const handleQuickInitDefaultCols = async () => {
    const defaults = buildDefaultPreMeetingColumns(orgNodes, members);
    if (defaults.length === 0) {
      openConfigDrawer();
      return;
    }
    setSavingConfig(true);
    try {
      const res = await hqFetch<{
        success: boolean;
        data: { meetings: HqMeetingItem[] };
      }>("/api/hq/meetings", {
        method: "POST",
        body: {
          action: "CONFIGURE_PRE_MEETING_COLUMNS",
          id: meeting.id,
          use_pre_meeting_doc: true,
          pre_meeting_col_layout: colLayout,
          pre_meeting_columns: defaults,
        },
      });
      if (res.data?.meetings) {
        onUpdatedMeetings(res.data.meetings);
        notifyHqMeetingsMutated();
      }
    } catch (err: any) {
      alert(err?.message || "부서 단 초기화 중 오류가 발생했습니다.");
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSaveConfig = async (
    nextColsInput?: HqPreMeetingDeptColumn[],
    nextLayoutInput?: HqPreMeetingColLayout
  ) => {
    const targetCols = (nextColsInput || configDraftCols).map((c, idx) => ({
      ...c,
      order: idx,
    }));
    const targetLayout =
      nextLayoutInput !== undefined ? nextLayoutInput : colLayout;

    setSavingConfig(true);
    try {
      const res = await hqFetch<{
        success: boolean;
        data: { meetings: HqMeetingItem[] };
      }>("/api/hq/meetings", {
        method: "POST",
        body: {
          action: "CONFIGURE_PRE_MEETING_COLUMNS",
          id: meeting.id,
          use_pre_meeting_doc: true,
          pre_meeting_col_layout: targetLayout,
          pre_meeting_columns: targetCols,
        },
      });
      if (res.data?.meetings) {
        onUpdatedMeetings(res.data.meetings);
        notifyHqMeetingsMutated();
      }
      if (!nextColsInput) {
        setConfigOpen(false);
      }
    } catch (err: any) {
      alert(err?.message || "부서 단 설정 저장에 실패했습니다.");
    } finally {
      setSavingConfig(false);
    }
  };

  const handleChangeLayout = (next: HqPreMeetingColLayout) => {
    setColLayout(next);
    if (canConfigureBoard && columns.length > 0) {
      void handleSaveConfig(columns, next);
    }
  };

  const handleSaveSingleColumn = async (col: HqPreMeetingDeptColumn) => {
    const text = draftByDeptId[col.dept_id] ?? col.content ?? "";
    setSavingDeptId(col.dept_id);
    try {
      const res = await hqFetch<{
        success: boolean;
        data: { meetings: HqMeetingItem[] };
      }>("/api/hq/meetings", {
        method: "POST",
        body: {
          action: "SAVE_PRE_MEETING_COLUMN",
          id: meeting.id,
          dept_id: col.dept_id,
          dept_name: col.dept_name,
          content: text,
        },
      });
      setDirtyDeptIds((prev) => ({ ...prev, [col.dept_id]: false }));
      setJustSavedDeptId(col.dept_id);
      setTimeout(() => {
        setJustSavedDeptId((cur) => (cur === col.dept_id ? null : cur));
      }, 2000);

      if (res.data?.meetings) {
        onUpdatedMeetings(res.data.meetings);
        notifyHqMeetingsMutated();
      }
    } catch (err: any) {
      alert(err?.message || `[${col.dept_name}] 단 저장에 실패했습니다.`);
    } finally {
      setSavingDeptId(null);
    }
  };

  const handleSaveAiNotes = async () => {
    setSavingAiNotes(true);
    try {
      const res = await hqFetch<{
        success: boolean;
        data: { meetings: HqMeetingItem[] };
      }>("/api/hq/meetings", {
        method: "POST",
        body: {
          action: "SAVE_SUMMARY_NOTES",
          id: meeting.id,
          summary_notes: aiNotesDraft,
          mode: "REPLACE",
        },
      });
      if (res.data?.meetings) {
        onUpdatedMeetings(res.data.meetings);
        notifyHqMeetingsMutated();
      }
      setEditingAiNotes(false);
    } catch (err: any) {
      alert(err?.message || "회의 결과 저장 실패");
    } finally {
      setSavingAiNotes(false);
    }
  };

  const handleCopyIntegratedText = async () => {
    try {
      await navigator.clipboard.writeText(
        formatIntegratedMeetingMinutesText(meeting)
      );
      setCopiedToast(true);
      setTimeout(() => setCopiedToast(false), 2000);
    } catch {
      alert("클립보드 복사에 실패했습니다.");
    }
  };

  const toggleDeptInConfig = (deptId: string, deptName: string) => {
    setConfigDraftCols((prev) => {
      const exists = prev.some(
        (c) => c.dept_id === deptId || c.dept_name === deptName
      );
      if (exists) {
        return prev.filter(
          (c) => c.dept_id !== deptId && c.dept_name !== deptName
        );
      }
      return [
        ...prev,
        {
          dept_id: deptId,
          dept_name: deptName,
          order: prev.length,
          writer_member_id: null,
          writer_member_name: null,
          content: "",
          updated_by_name: null,
          updated_at: null,
        },
      ];
    });
  };

  const moveConfigCol = (idx: number, dir: -1 | 1) => {
    setConfigDraftCols((prev) => {
      const target = idx + dir;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      return copy.map((c, i) => ({ ...c, order: i }));
    });
  };

  const addCustomConfigCol = () => {
    const clean = customDeptInput.trim();
    if (!clean) return;
    if (configDraftCols.some((c) => c.dept_name === clean)) {
      setCustomDeptInput("");
      return;
    }
    setConfigDraftCols((prev) => [
      ...prev,
      {
        dept_id: `custom-${Date.now()}-${clean}`,
        dept_name: clean,
        order: prev.length,
        writer_member_id: null,
        writer_member_name: null,
        content: "",
        updated_by_name: null,
        updated_at: null,
      },
    ]);
    setCustomDeptInput("");
  };

  const writtenCount = columns.filter(
    (c) => Boolean((c.content || "").trim())
  ).length;

  const gridClass =
    colLayout === 2
      ? "grid grid-cols-1 md:grid-cols-2 gap-4"
      : colLayout === 3
        ? "grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4"
        : colLayout === 4
          ? "grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3.5"
          : "flex gap-3.5 overflow-x-auto pb-2 items-stretch";

  return (
    <div className="fixed inset-0 z-[58] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-0 sm:p-3">
      <div
        className={`bg-[#F8FAFC] flex flex-col overflow-hidden shadow-2xl border border-slate-200 transition-all ${
          isFullscreen
            ? "w-screen h-screen rounded-none"
            : "w-full max-w-[1520px] h-[100dvh] sm:h-[93vh] sm:rounded-3xl"
        }`}
      >
        {/* 상단 시트 컨트롤 헤더 */}
        <div className="bg-slate-900 text-white px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-9 h-9 rounded-xl bg-sky-500/20 border border-sky-400/30 flex items-center justify-center text-lg shrink-0">
              📊
            </span>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-[15.5px] font-extrabold truncate">
                  {meeting.title}
                </h2>
                <span className="px-2 py-0.5 rounded-full bg-white/10 text-sky-300 text-[11px] font-extrabold shrink-0">
                  작성 {writtenCount}/{columns.length}개 단
                </span>
              </div>
              <div className="text-xs text-slate-300 truncate mt-0.5">
                {meeting.has_schedule && meeting.start_at
                  ? `🕒 ${new Date(meeting.start_at).toLocaleString("ko-KR", {
                      year: "numeric",
                      month: "2-digit",
                      day: "2-digit",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}`
                  : "일정 미정"}
                {meeting.location_or_url ? ` · 📍 ${meeting.location_or_url}` : ""}
                {` · 참석 ${meeting.attendees.length}명`}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {/* 단 수 선택기 */}
            <div className="inline-flex rounded-lg bg-slate-800 p-0.5 border border-slate-700">
              {(
                [
                  { v: 0 as HqPreMeetingColLayout, label: "시트형" },
                  { v: 2 as HqPreMeetingColLayout, label: "2단" },
                  { v: 3 as HqPreMeetingColLayout, label: "3단" },
                  { v: 4 as HqPreMeetingColLayout, label: "4단" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.v}
                  type="button"
                  onClick={() => handleChangeLayout(opt.v)}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-extrabold transition-colors ${
                    colLayout === opt.v
                      ? "bg-sky-500 text-slate-950"
                      : "text-slate-300 hover:text-white"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setLargeFont((v) => !v)}
              title="회의실 화면 투사용 글자 크기 확대"
              className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-extrabold transition-colors ${
                largeFont
                  ? "bg-amber-400 text-slate-950 border-amber-300"
                  : "bg-white/10 hover:bg-white/15 text-slate-200 border-white/15"
              }`}
            >
              가+
            </button>

            <button
              type="button"
              onClick={() => setIsFullscreen((v) => !v)}
              className="hidden sm:inline-flex px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 border border-white/15 text-[11px] font-bold text-slate-200"
            >
              {isFullscreen ? "창 모드" : "🖥️ 전체화면"}
            </button>

            {canConfigureBoard && (
              <button
                type="button"
                onClick={() =>
                  configOpen ? setConfigOpen(false) : openConfigDrawer()
                }
                className={`px-3 py-1.5 rounded-lg text-xs font-extrabold transition-colors ${
                  configOpen
                    ? "bg-sky-400 text-slate-950"
                    : "bg-white/10 hover:bg-white/20 text-white"
                }`}
              >
                ⚙️ 부서 단 설정
              </button>
            )}

            {onOpenScheduleEdit && (
              <button
                type="button"
                onClick={() => onOpenScheduleEdit(meeting)}
                className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-bold text-slate-200"
              >
                일정·참석자
              </button>
            )}

            {!meeting.minutes_restricted && (
              <>
                <button
                  type="button"
                  onClick={() => void handleCopyIntegratedText()}
                  className="px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-bold text-slate-200"
                >
                  {copiedToast ? "✓ 복사됨" : "📋 전체복사"}
                </button>

                <button
                  type="button"
                  onClick={() => onOpenAiRecorder(meeting)}
                  className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-extrabold shadow-xs flex items-center gap-1"
                >
                  <span>🎙️</span>
                  <span>AI 회의 녹음 · 요약 붙이기</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={onClose}
              className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 text-white font-bold flex items-center justify-center ml-1"
            >
              ✕
            </button>
          </div>
        </div>

        {/* 부서 단 및 담당 조직장 설정 드로어 */}
        {configOpen && canConfigureBoard && (
          <div className="bg-white border-b border-slate-200 px-5 py-4 space-y-3 shrink-0 max-h-[44vh] overflow-y-auto">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-extrabold text-slate-900">
                  ⚙️ 사전 회의록 부서 단(컬럼) 구성 및 담당 작성자 지정
                </h3>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  각 부서의 <strong>조직장</strong>에게 해당 단의 작성 권한이 자동으로 부여되며, 조직장이 부재중일 때만 대리 작성자를 지정하면 됩니다. (기존 작성 내용은 안전하게 유지됩니다.)
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    setConfigDraftCols(
                      buildDefaultPreMeetingColumns(orgNodes, members)
                    )
                  }
                  className="px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-[11px] font-extrabold text-slate-700"
                >
                  + 전체 부서 한 번에 담기
                </button>
                <button
                  type="button"
                  disabled={savingConfig}
                  onClick={() => void handleSaveConfig()}
                  className="px-3.5 py-1.5 rounded-lg bg-brand text-white text-xs font-extrabold disabled:opacity-50"
                >
                  {savingConfig ? "적용 중..." : "✓ 단 구성 적용"}
                </button>
              </div>
            </div>

            {/* 부서 빠른 토글 칩 */}
            <div className="flex flex-wrap items-center gap-1.5">
              {deptOptions.map((opt) => {
                const selected = configDraftCols.some(
                  (c) =>
                    c.dept_id === opt.deptId || c.dept_name === opt.deptName
                );
                return (
                  <button
                    key={opt.deptId}
                    type="button"
                    onClick={() => toggleDeptInConfig(opt.deptId, opt.deptName)}
                    className={`px-2.5 py-1 rounded-full border text-xs font-bold transition-colors flex items-center gap-1 ${
                      selected
                        ? "bg-blue-600 text-white border-blue-600"
                        : "bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100"
                    }`}
                  >
                    <span>{selected ? "✓" : "+"}</span>
                    <span>{opt.deptName}</span>
                    {opt.leaderName && (
                      <span
                        className={`text-[10.5px] ${
                          selected ? "text-blue-100" : "text-slate-400"
                        }`}
                      >
                        ({opt.leaderName})
                      </span>
                    )}
                  </button>
                );
              })}

              <div className="inline-flex items-center gap-1 ml-1">
                <input
                  type="text"
                  value={customDeptInput}
                  onChange={(e) => setCustomDeptInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addCustomConfigCol();
                    }
                  }}
                  placeholder="직접 단 이름 추가..."
                  className="px-2.5 py-1 rounded-lg border border-slate-200 text-xs font-semibold w-36 outline-none focus:border-brand"
                />
                <button
                  type="button"
                  onClick={addCustomConfigCol}
                  className="px-2.5 py-1 rounded-lg bg-slate-800 text-white text-[11px] font-bold"
                >
                  추가
                </button>
              </div>
            </div>

            {/* 선택된 단 순서 & 작성자 오버라이드 리스트 */}
            {configDraftCols.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 pt-1">
                {configDraftCols.map((col, idx) => {
                  const autoLeader = resolvePreMeetingColumnWriterInfo({
                    column: {
                      ...col,
                      writer_member_id: null,
                      writer_member_name: null,
                    },
                    members,
                    orgNodes,
                  });
                  return (
                    <div
                      key={col.dept_id}
                      className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-1.5">
                          <span className="px-1.5 py-0.2 rounded bg-slate-800 text-white text-[10px] font-extrabold">
                            {idx + 1}단
                          </span>
                          <span className="text-xs font-extrabold text-slate-900 truncate">
                            {col.dept_name}
                          </span>
                        </div>
                        <select
                          value={col.writer_member_id || ""}
                          onChange={(e) => {
                            const val = e.target.value;
                            const found = visibleSelectableMembers.find(
                              (m) => m.instructor_id === val
                            );
                            setConfigDraftCols((prev) =>
                              prev.map((item, i) =>
                                i === idx
                                  ? {
                                      ...item,
                                      writer_member_id: found
                                        ? found.instructor_id
                                        : null,
                                      writer_member_name: found
                                        ? found.name
                                        : null,
                                    }
                                  : item
                              )
                            );
                          }}
                          className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 outline-none"
                        >
                          <option value="">
                            조직장 자동 매칭 (
                            {autoLeader.name
                              ? `${autoLeader.name} ${autoLeader.posLabel || ""}`.trim()
                              : "미지정"}
                            )
                          </option>
                          {visibleSelectableMembers.map((m) => (
                            <option
                              key={m.instructor_id}
                              value={m.instructor_id}
                            >
                              지정 작성자: {m.name}{" "}
                              {resolveMemberDisplayPosition(m)} ({m.department})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => moveConfigCol(idx, -1)}
                          className="w-6 h-6 rounded hover:bg-slate-200 text-slate-600 text-xs font-bold disabled:opacity-30"
                        >
                          ◀
                        </button>
                        <button
                          type="button"
                          disabled={idx === configDraftCols.length - 1}
                          onClick={() => moveConfigCol(idx, 1)}
                          className="w-6 h-6 rounded hover:bg-slate-200 text-slate-600 text-xs font-bold disabled:opacity-30"
                        >
                          ▶
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setConfigDraftCols((prev) =>
                              prev.filter((_, i) => i !== idx)
                            )
                          }
                          className="w-6 h-6 rounded hover:bg-rose-100 text-slate-400 hover:text-rose-600 text-xs font-bold"
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* 본문 스크롤 영역: (1) 공통 안건 배너 + (2) 다단 부서별 사전 회의록 시트 + (3) 결합된 AI 회의록 */}
        {meeting.minutes_restricted ? (
          <div className="flex-1 flex items-center justify-center p-6">
            <div className="max-w-md w-full rounded-3xl bg-white border border-slate-200 p-8 text-center space-y-2.5 shadow-xs">
              <div className="text-3xl">🔒</div>
              <h3 className="text-base font-extrabold text-slate-900">
                회의록 본문은 참석 구성원만 열람할 수 있습니다
              </h3>
              <p className="text-xs text-slate-500 leading-relaxed">
                이 미팅의 일정과 참석 대상은 공유되지만, 사전 안건·부서별 사전 회의록·AI 음성 회의록 본문은 주최자 및 참석 구성원에게만 공개됩니다.
              </p>
            </div>
          </div>
        ) : (
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-5">
          {meeting.agenda?.trim() && (
            <div className="rounded-2xl bg-white border border-slate-200 px-4 py-3 flex items-start gap-2.5 shadow-2xs">
              <span className="text-sm mt-0.5">📌</span>
              <div className="min-w-0 flex-1">
                <div className="text-[11px] font-extrabold text-slate-500">
                  공통 사전 안건 (Agenda)
                </div>
                <p
                  className={`text-slate-800 font-semibold whitespace-pre-wrap mt-0.5 ${
                    largeFont ? "text-sm" : "text-xs"
                  }`}
                >
                  {meeting.agenda}
                </p>
              </div>
            </div>
          )}

          {/* 다단 부서별 사전 회의록 보드 */}
          {columns.length === 0 ? (
            <div className="rounded-3xl bg-white border-2 border-dashed border-slate-300 py-16 px-6 text-center space-y-3">
              <div className="text-3xl">📊</div>
              <div className="space-y-1">
                <h3 className="text-sm font-extrabold text-slate-900">
                  아직 설정된 부서별 사전 회의록 단이 없습니다
                </h3>
                <p className="text-xs text-slate-500">
                  구글 시트처럼 부서별로 단을 나누면 각 부서의 조직장이 회의 전에 자신의 파트를 작성하고 회의 시간에 한눈에 띄워 볼 수 있습니다.
                </p>
              </div>
              {canConfigureBoard && (
                <div className="flex items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    disabled={savingConfig}
                    onClick={() => void handleQuickInitDefaultCols()}
                    className="px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-extrabold shadow-xs disabled:opacity-50"
                  >
                    ⚡ 우리 회사 노출 부서로 다단 시트 즉시 생성하기
                  </button>
                  <button
                    type="button"
                    onClick={openConfigDrawer}
                    className="px-4 py-2.5 rounded-xl bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 text-xs font-bold"
                  >
                    직접 부서 선택하기
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className={gridClass}>
              {columns.map((col, idx) => {
                const topAccent =
                  ACCENT_TOP_BORDERS[idx % ACCENT_TOP_BORDERS.length];
                const writerInfo = resolvePreMeetingColumnWriterInfo({
                  column: col,
                  members,
                  orgNodes,
                });
                const canWriteThisCol = canMemberEditPreMeetingColumn({
                  me,
                  callerId: me?.instructor_id || "",
                  callerName: me?.name,
                  isOrganizer,
                  isHqAdmin,
                  isHrManager,
                  column: col,
                  members,
                  orgNodes,
                });
                const isMyDesignatedCol = Boolean(
                  me &&
                    writerInfo.memberId &&
                    String(writerInfo.memberId) === String(me.instructor_id)
                );

                const val = draftByDeptId[col.dept_id] ?? col.content ?? "";
                const isDirty = Boolean(dirtyDeptIds[col.dept_id]);
                const isSavingThis = savingDeptId === col.dept_id;
                const isJustSaved = justSavedDeptId === col.dept_id;

                return (
                  <div
                    key={col.dept_id}
                    className={`rounded-2xl bg-white border border-slate-200 border-t-4 ${topAccent} shadow-xs flex flex-col overflow-hidden ${
                      colLayout === 0
                        ? "min-w-[310px] sm:min-w-[340px] flex-1"
                        : "min-w-0"
                    }`}
                  >
                    {/* 단 상단 헤더 */}
                    <div className="px-4 py-3 bg-slate-50/80 border-b border-slate-200/80 flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <h3 className="text-[13.5px] font-extrabold text-slate-900">
                            {col.dept_name}
                          </h3>
                          {isMyDesignatedCol && (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-extrabold">
                              내 담당 단
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-500 font-semibold mt-0.5 truncate">
                          ✍️{" "}
                          {writerInfo.name
                            ? `${writerInfo.isExplicit ? "작성자" : "조직장"}: ${
                                writerInfo.name
                              }${
                                writerInfo.posLabel
                                  ? ` ${writerInfo.posLabel}`
                                  : ""
                              }`
                            : "조직장 미지정 (주최자·관리자 작성 가능)"}
                        </div>
                      </div>

                      <div className="text-right shrink-0">
                        {col.updated_at ? (
                          <span className="inline-block px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10.5px] font-bold">
                            {formatShortTime(col.updated_at)}
                            {col.updated_by_name
                              ? ` · ${col.updated_by_name}`
                              : ""}
                          </span>
                        ) : (
                          <span className="inline-block px-2 py-0.5 rounded-md bg-slate-100 text-slate-400 text-[10.5px] font-bold">
                            미작성
                          </span>
                        )}
                      </div>
                    </div>

                    {/* 단 본문 영역 */}
                    {canWriteThisCol ? (
                      <div className="flex-1 flex flex-col">
                        <textarea
                          value={val}
                          onChange={(e) => {
                            const nextText = e.target.value;
                            setDraftByDeptId((prev) => ({
                              ...prev,
                              [col.dept_id]: nextText,
                            }));
                            setDirtyDeptIds((prev) => ({
                              ...prev,
                              [col.dept_id]: nextText !== (col.content || ""),
                            }));
                          }}
                          onKeyDown={(e) => {
                            if ((e.ctrlKey || e.metaKey) && e.key === "s") {
                              e.preventDefault();
                              void handleSaveSingleColumn(col);
                            }
                          }}
                          placeholder={`[${col.dept_name}] 회의 사전 공유 사항을 작성해 주세요.\n(하단 '기본 양식 넣기' 또는 Ctrl+S 즉시 저장 지원)`}
                          className={`flex-1 w-full min-h-[260px] p-4 outline-none resize-y font-medium text-slate-800 leading-relaxed bg-white ${
                            largeFont ? "text-[14.5px]" : "text-[12.5px]"
                          }`}
                        />
                        <div className="px-3.5 py-2 bg-slate-50 border-t border-slate-100 flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              const nextText = val.trim()
                                ? `${val.trim()}\n\n${PRE_MEETING_DEFAULT_TEMPLATE}`
                                : PRE_MEETING_DEFAULT_TEMPLATE;
                              setDraftByDeptId((prev) => ({
                                ...prev,
                                [col.dept_id]: nextText,
                              }));
                              setDirtyDeptIds((prev) => ({
                                ...prev,
                                [col.dept_id]: true,
                              }));
                            }}
                            className="text-[11px] font-bold text-slate-500 hover:text-slate-800"
                          >
                            + 기본 양식 넣기
                          </button>

                          <div className="flex items-center gap-2">
                            {isJustSaved ? (
                              <span className="text-[11px] font-extrabold text-emerald-600">
                                ✓ 저장 완료
                              </span>
                            ) : isDirty ? (
                              <span className="text-[11px] font-bold text-amber-600">
                                수정됨 · 저장 필요
                              </span>
                            ) : null}

                            <button
                              type="button"
                              disabled={isSavingThis || !isDirty}
                              onClick={() => void handleSaveSingleColumn(col)}
                              className={`px-3 py-1 rounded-lg text-xs font-extrabold transition-colors ${
                                isDirty
                                  ? "bg-slate-900 hover:bg-slate-800 text-white shadow-2xs"
                                  : "bg-slate-200 text-slate-400 cursor-default"
                              }`}
                            >
                              {isSavingThis ? "저장 중..." : "💾 단 저장"}
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="flex-1 flex flex-col justify-between min-h-[260px] p-4 bg-white">
                        {val.trim() ? (
                          <div
                            className={`whitespace-pre-wrap text-slate-800 font-medium leading-relaxed ${
                              largeFont ? "text-[14.5px]" : "text-[12.5px]"
                            }`}
                          >
                            {val}
                          </div>
                        ) : (
                          <div className="flex-1 flex items-center justify-center text-center text-xs text-slate-400 font-semibold py-10">
                            아직 {col.dept_name} 조직장이 작성한 사전 회의록이 없습니다.
                          </div>
                        )}
                        <div className="pt-3 mt-3 border-t border-slate-100 text-[10.5px] text-slate-400 font-medium flex items-center justify-between">
                          <span>🔒 {col.dept_name} 조직장 작성 영역</span>
                          <span>열람 전용</span>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* 하단 결합 섹션: 사전 회의록 + AI 회의록 요약 및 최종 결정 사항 */}
          <div className="rounded-2xl bg-white border border-slate-200 shadow-xs overflow-hidden">
            <div className="px-5 py-3.5 bg-gradient-to-r from-slate-900 to-slate-800 text-white flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span>✨</span>
                <h3 className="text-xs sm:text-[13.5px] font-extrabold">
                  회의 결과 · AI 회의록 요약 결합 영역
                </h3>
                <span className="text-[11px] text-slate-300 font-medium hidden sm:inline">
                  (사전 회의록으로 회의를 진행하며 녹음하면 이 영역에 AI 요약이 자동으로 붙습니다)
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                {!editingAiNotes ? (
                  <>
                    <button
                      type="button"
                      onClick={() => onOpenAiRecorder(meeting)}
                      className="px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[11.5px] font-extrabold"
                    >
                      🎙️ 실시간 녹음 · 음성파일 AI 요약 붙이기
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAiNotesDraft(meeting.summary_notes || "");
                        setEditingAiNotes(true);
                      }}
                      className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white text-[11.5px] font-bold"
                    >
                      ✏️ 직접 편집
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setEditingAiNotes(false)}
                      className="px-2.5 py-1 rounded-lg bg-white/10 text-slate-200 text-[11.5px] font-bold"
                    >
                      취소
                    </button>
                    <button
                      type="button"
                      disabled={savingAiNotes}
                      onClick={() => void handleSaveAiNotes()}
                      className="px-3 py-1 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-[11.5px] font-extrabold"
                    >
                      {savingAiNotes ? "저장 중..." : "💾 회의 결과 저장"}
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="p-5 space-y-3">
              {!editingAiNotes && meeting.summary_notes?.trim() && (
                <HqSavedMinutesSpeakerAssigner
                  summaryNotes={meeting.summary_notes}
                  attendees={meeting.attendees}
                  meetingId={meeting.id}
                  onSavedMeetings={onUpdatedMeetings}
                  compact
                />
              )}
              {editingAiNotes ? (
                <textarea
                  rows={8}
                  value={aiNotesDraft}
                  onChange={(e) => setAiNotesDraft(e.target.value)}
                  placeholder="AI 회의록 요약 및 회의 중 확정된 결정 사항·후속 실행 과제를 입력하거나 [실시간 녹음 · 음성파일 AI 요약 붙이기]로 자동 완성하세요."
                  className={`w-full rounded-xl border border-slate-300 p-3.5 outline-none focus:border-brand font-medium text-slate-800 leading-relaxed ${
                    largeFont ? "text-[14.5px]" : "text-[12.5px]"
                  }`}
                />
              ) : meeting.summary_notes?.trim() ? (
                <HqFormattedSummaryNotesView
                  summaryNotes={meeting.summary_notes}
                  meetingKey={meeting.id}
                  largeFont={largeFont}
                />
              ) : (
                <div className="py-8 text-center space-y-2">
                  <p className="text-xs font-bold text-slate-500">
                    아직 결합된 AI 회의록 요약이나 최종 결정 사항이 없습니다.
                  </p>
                  <p className="text-[11.5px] text-slate-400">
                    위 부서별 사전 회의록을 띄워놓고 회의를 진행하면서 우측 상단{" "}
                    <strong className="text-rose-600">
                      [🎙️ AI 회의 녹음 · 요약 붙이기]
                    </strong>
                    를 누르면 회의 종료 후 요약본이 이곳에 자동으로 붙습니다.
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
        )}
      </div>
    </div>
  );
}
