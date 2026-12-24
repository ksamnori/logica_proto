// src/app/(dashboard)/clinic-pad-preview/page.tsx
"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { checkIsSuperAdmin } from "@/lib/superAdminCheck";
import ClinicPreviewSimulator, {
  type PadBoxKey,
  type PadPortalContext,
  type PadStudentSession,
  type PadTask,
  type PadTaskProgress,
} from "@/components/clinic/ClinicPreviewSimulator";
import { renderPadBoardHtml } from "@/lib/clinic-pad-preview/padBoardHtml";
import {
  loadPadPortal,
  loadPadTask,
  searchPadStudents,
  type PadPortalData,
  type PadPortalItem,
  type PadStudent,
} from "@/lib/clinic-pad-preview/padPreviewData";
import PadStudentPortal, { type PadTaskOverlay } from "./_components/PadStudentPortal";

const toMessage = (e: unknown) => (e instanceof Error ? e.message : "알 수 없는 오류가 발생했습니다.");

/** 최고관리자 전용: 학생 로그인 없이 테스트 학생의 클리닉 포털·패드를 열어 보는 화면 */
export default function ClinicPadPreviewPage() {
  const router = useRouter();
  const frameRef = useRef<HTMLDivElement>(null);
  const loadSeqRef = useRef(0);

  const [isAuthorized, setIsAuthorized] = useState(false);
  const [keyword, setKeyword] = useState("");
  const [students, setStudents] = useState<PadStudent[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [error, setError] = useState("");

  const [student, setStudent] = useState<PadStudent | null>(null);
  const [portalData, setPortalData] = useState<PadPortalData | null>(null);
  const [isLoadingStudent, setIsLoadingStudent] = useState(false);
  const [isLoadingTask, setIsLoadingTask] = useState(false);

  // 과제를 바꾸거나 초기화할 때마다 값을 올려 패드를 새로 띄움
  const [padRun, setPadRun] = useState(0);
  const [task, setTask] = useState<PadTask | null>(null);
  const [session, setSession] = useState<PadStudentSession | null>(null);
  const [saved, setSaved] = useState<Record<string, { task: PadTask; progress: PadTaskProgress }>>({});

  const [selectedClass, setSelectedClass] = useState("");
  const [selectedTaskIdx, setSelectedTaskIdx] = useState<Record<string, number>>({});
  const [isSupervisorOpen, setIsSupervisorOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const runSearch = useCallback(async (kw: string) => {
    setIsSearching(true);
    setError("");
    try {
      setStudents(await searchPadStudents(kw));
    } catch (e) {
      setStudents([]);
      setError(toMessage(e));
    } finally {
      setIsSearching(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const isSuperAdmin = await checkIsSuperAdmin();
      if (cancelled) return;
      if (!isSuperAdmin) {
        alert("⛔ 클리닉패드 미리보기는 최고관리자 전용 화면입니다.");
        router.replace("/home");
        return;
      }
      setIsAuthorized(true);
      void runSearch("");
    })();
    return () => {
      cancelled = true;
    };
  }, [router, runSearch]);

  useEffect(() => {
    const onChange = () => setIsFullscreen(document.fullscreenElement === frameRef.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const openStudent = useCallback(async (next: PadStudent) => {
    const seq = ++loadSeqRef.current;
    setStudent(next);
    setPortalData(null);
    setTask(null);
    setSession(null);
    setSaved({});
    setSelectedTaskIdx({});
    setSelectedClass(next.classes[0]);
    setIsSupervisorOpen(false);
    setIsLoadingTask(false);
    setPadRun((n) => n + 1);
    setError("");
    setIsLoadingStudent(true);
    try {
      const loaded = await loadPadPortal(next);
      if (seq === loadSeqRef.current) setPortalData(loaded);
    } catch (e) {
      if (seq === loadSeqRef.current) setError(toMessage(e));
    } finally {
      if (seq === loadSeqRef.current) setIsLoadingStudent(false);
    }
  }, []);

  const closeStudent = () => {
    loadSeqRef.current++;
    setStudent(null);
    setPortalData(null);
    setTask(null);
    setIsLoadingStudent(false);
    setIsLoadingTask(false);
    setError("");
  };

  const startTask = async (ctx: PadPortalContext, box: PadBoxKey, item: PadPortalItem | null) => {
    if (!student || !portalData || isLoadingTask) return;
    const nextKey = box === "print" ? "print" : item?.key;
    if (!nextKey) return;
    if (task?.key === nextKey) {
      ctx.resumeTask();
      return;
    }
    const current = ctx.prepareTaskSwitch();
    if (!current) return;

    const seq = loadSeqRef.current;
    setIsLoadingTask(true);
    try {
      const next =
        saved[nextKey] ||
        (await loadPadTask({
          student,
          className: selectedClass,
          box,
          item,
          incorrectQids: portalData.incorrectQids,
        }));
      if (seq !== loadSeqRef.current) return;
      if (next.task.questions.length === 0) {
        alert("이 학습에는 불러올 문항이 없습니다.");
        return;
      }
      setSaved((prev) => ({
        ...prev,
        ...(task ? { [task.key]: { task, progress: current.progress } } : {}),
        [nextKey]: next,
      }));
      setSession(current.session);
      setTask(next.task);
      setPadRun((n) => n + 1);
    } catch (e) {
      if (seq === loadSeqRef.current) alert(`문항을 불러오지 못했습니다.\n${toMessage(e)}`);
    } finally {
      if (seq === loadSeqRef.current) setIsLoadingTask(false);
    }
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void frameRef.current?.requestFullscreen?.().catch(() => {});
  };

  const renderPortal = (ctx: PadPortalContext) => {
    if (!student || !portalData) return null;
    const overlay: PadTaskOverlay = {};
    Object.entries(saved).forEach(([key, s]) => {
      overlay[key] = {
        status: s.progress.assignmentStatus,
        score: s.progress.initialScore,
        remain: s.progress.remain,
      };
    });
    if (task) {
      overlay[task.key] = {
        status: ctx.assignmentStatus,
        score: ctx.initialScore,
        remain: ctx.remain,
      };
    }
    return (
      <PadStudentPortal
        ctx={ctx}
        student={student}
        data={portalData}
        overlay={overlay}
        selectedClass={selectedClass}
        onSelectClass={setSelectedClass}
        selectedTaskIdx={selectedTaskIdx}
        onSelectTask={(cardKey, idx) => setSelectedTaskIdx((prev) => ({ ...prev, [cardKey]: idx }))}
        isLoadingTask={isLoadingTask}
        onStart={(box, item) => void startTask(ctx, box, item)}
      />
    );
  };

  if (!isAuthorized) return <div className="flex-1 bg-slate-50" />;

  const barButton =
    "text-xs font-bold px-3 py-1.5 rounded-lg bg-slate-700 text-slate-100 hover:bg-slate-600 transition-colors whitespace-nowrap";

  return (
    <div ref={frameRef} className="flex-1 min-h-0 flex flex-col bg-slate-100">
      {/* 관리자용 도구 막대 (학생 화면에는 없는 부분) */}
      <div className="bg-slate-900 text-white px-4 py-2 flex items-center gap-3 shrink-0">
        <span className="bg-violet-600 text-white font-bold px-2 py-0.5 rounded text-[11px] whitespace-nowrap">
          최고관리자 전용
        </span>
        <h1 className="text-sm font-bold whitespace-nowrap">클리닉패드 미리보기</h1>
        <span className="text-xs text-slate-400 truncate">
          전자칠판 변환 적용 · 답안과 점수는 저장되지 않습니다
        </span>
        <div className="ml-auto flex items-center gap-2 shrink-0">
          {student && (
            <>
              <button type="button" onClick={closeStudent} className={barButton}>
                학생 바꾸기
              </button>
              <button type="button" onClick={() => void openStudent(student)} className={barButton}>
                처음부터 다시
              </button>
              <button
                type="button"
                onClick={() => setIsSupervisorOpen((v) => !v)}
                className={barButton}
                aria-pressed={isSupervisorOpen}
              >
                {isSupervisorOpen ? "관제탑 접기" : "관제탑 보기"}
              </button>
            </>
          )}
          <button type="button" onClick={toggleFullscreen} className={barButton}>
            {isFullscreen ? "전체화면 끝내기" : "전체화면"}
          </button>
        </div>
      </div>

      {/* transform을 주어 패드 안의 fixed 팝업이 메뉴를 덮지 않고 이 영역 안에만 뜨게 함 */}
      <div className="flex-1 min-h-0 relative overflow-hidden" style={{ transform: "translateZ(0)" }}>
        {!student ? (
          <div className="h-full overflow-y-auto p-6 md:p-10">
            <section className="max-w-3xl mx-auto bg-white border border-slate-200 rounded-2xl shadow-sm p-6 md:p-8">
              <h2 className="text-xl font-bold text-slate-800">학생 불러오기</h2>
              <p className="text-sm text-slate-500 mt-1">
                이름에 &lsquo;테스트&rsquo;가 들어간 학생을 먼저 보여 줍니다. 다른 학생은 이름으로 찾으세요.
              </p>
              <form
                className="flex gap-2 mt-5"
                onSubmit={(e) => {
                  e.preventDefault();
                  void runSearch(keyword);
                }}
              >
                <input
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  placeholder="학생 이름"
                  aria-label="학생 이름"
                  className="flex-1 min-w-0 border border-slate-300 rounded-xl px-4 py-2.5 text-sm outline-none focus:border-brand"
                />
                <button
                  type="submit"
                  disabled={isSearching}
                  className="bg-brand text-white font-bold text-sm px-5 py-2.5 rounded-xl disabled:opacity-50"
                >
                  {isSearching ? "찾는 중" : "찾기"}
                </button>
              </form>
              {error && <p className="mt-4 text-sm font-bold text-rose-600">{error}</p>}
              <ul className="mt-5 divide-y divide-slate-100">
                {students.map((s) => (
                  <li key={s.id} className="flex items-center gap-3 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="font-bold text-slate-800 truncate">{s.name}</p>
                      <p className="text-xs text-slate-500 truncate">{s.classes.join(", ")}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void openStudent(s)}
                      className="text-sm font-bold text-brand border border-blue-200 bg-blue-50 hover:bg-blue-100 px-4 py-2 rounded-xl"
                    >
                      패드 열기
                    </button>
                  </li>
                ))}
              </ul>
              {!isSearching && !error && students.length === 0 && (
                <p className="mt-2 py-8 text-center text-sm text-slate-500">
                  해당하는 학생이 없습니다. 다른 이름으로 찾아보세요.
                </p>
              )}
            </section>
          </div>
        ) : isLoadingStudent || !portalData ? (
          <div className="h-full flex flex-col items-center justify-center gap-4 text-slate-600">
            {error ? (
              <>
                <p className="font-bold text-rose-600">{error}</p>
                <button
                  type="button"
                  onClick={() => void openStudent(student)}
                  className="bg-brand text-white font-bold text-sm px-5 py-2.5 rounded-xl"
                >
                  다시 불러오기
                </button>
              </>
            ) : (
              <p className="font-bold">{student.name} 학생의 학습 목록을 불러오고 있습니다...</p>
            )}
          </div>
        ) : (
          <ClinicPreviewSimulator
            key={padRun}
            pad={{
              student,
              task,
              progress: task ? saved[task.key]?.progress : null,
              session,
              isSupervisorOpen,
              onSupervisorOpenChange: setIsSupervisorOpen,
              renderPortal,
              formatRichText: renderPadBoardHtml,
              onReset: () => void openStudent(student),
            }}
          />
        )}
      </div>
    </div>
  );
}
