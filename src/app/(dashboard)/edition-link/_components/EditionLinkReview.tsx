"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callApi, loadMathJax } from "@/lib/edition-link/reviewClient";
import type { CheckFlag, EditionPair, LinkStatus } from "@/lib/edition-link/matchEditions";
import PairCard, { FLAG_LABEL } from "./PairCard";

const PAGE_SIZE = 20;

type StatusFilter = LinkStatus | "ALL";
type CheckFilter = "ALL" | "CLEAN" | CheckFlag;
interface BookOption {
  key: string;
  units: number[];
}

export default function EditionLinkReview() {
  const [books, setBooks] = useState<BookOption[]>([]);
  const [book, setBook] = useState("");
  const [pairs, setPairs] = useState<EditionPair[]>([]);
  const [totals, setTotals] = useState({ old: 0, draft: 0 });
  const [unit, setUnit] = useState(0);
  const [status, setStatus] = useState<StatusFilter>("PENDING");
  const [check, setCheck] = useState<CheckFilter>("ALL");
  const [shownIds, setShownIds] = useState<string[]>([]);
  const [page, setPage] = useState(0);
  const [activeId, setActiveId] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const requestRef = useRef(0);

  useEffect(() => {
    loadMathJax();
    callApi("/api/edition-link").then((r) => {
      setLoading(false);
      if (!r.ok) return setError(r.error);
      setBooks(r.body.books);
    });
  }, []);

  /** 조건에 맞는 문항을 새로 추립니다. 결정한 카드가 눈앞에서 사라지지 않도록 이때만 목록이 바뀝니다. */
  const refreshList = useCallback((list: EditionPair[], u: number, s: StatusFilter, c: CheckFilter, p = 0) => {
    const ids = list
      .filter(
        (x) =>
          !x.sameRow &&
          (!u || x.draft.unit === u) &&
          (s === "ALL" || x.status === s) &&
          (c === "ALL" || (c === "CLEAN" ? x.flags.length === 0 : x.flags.includes(c)))
      )
      .map((x) => x.id);
    const last = Math.max(0, Math.ceil(ids.length / PAGE_SIZE) - 1);
    const next = Math.min(p, last);
    setShownIds(ids);
    setPage(next);
    setActiveId(ids[next * PAGE_SIZE] || "");
  }, []);

  const openBook = async (key: string) => {
    const req = ++requestRef.current;
    setBook(key);
    setPairs([]);
    setShownIds([]);
    setUnit(0);
    setError("");
    if (!key) return setLoading(false);
    setLoading(true);
    const r = await callApi(`/api/edition-link?book=${encodeURIComponent(key)}`);
    if (req !== requestRef.current) return;
    setLoading(false);
    if (!r.ok) return setError(r.error);
    setPairs(r.body.pairs);
    setTotals(r.body.totals);
    refreshList(r.body.pairs, 0, status, check);
  };

  const applyFilter = (next: { unit?: number; status?: StatusFilter; check?: CheckFilter }) => {
    const u = next.unit ?? unit;
    const s = next.status ?? status;
    const c = next.check ?? check;
    setUnit(u);
    setStatus(s);
    setCheck(c);
    refreshList(pairs, u, s, c);
  };

  const byId = useMemo(() => new Map(pairs.map((p) => [p.id, p])), [pairs]);
  const visible = useMemo(
    () => shownIds.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((id) => byId.get(id)).filter((p): p is EditionPair => Boolean(p)),
    [shownIds, page, byId]
  );
  const pageCount = Math.max(1, Math.ceil(shownIds.length / PAGE_SIZE));

  const inUnit = useMemo(() => pairs.filter((p) => !p.sameRow && (!unit || p.draft.unit === unit)), [pairs, unit]);
  const counts = useMemo(() => {
    const n = { PENDING: 0, SAME: 0, DIFFERENT: 0 };
    inUnit.forEach((p) => n[p.status]++);
    return n;
  }, [inUnit]);
  const checkCount = (c: CheckFilter) =>
    inUnit.filter(
      (p) =>
        (status === "ALL" || p.status === status) &&
        (c === "ALL" || (c === "CLEAN" ? p.flags.length === 0 : p.flags.includes(c)))
    ).length;

  const save = useCallback(
    async (targets: EditionPair[], decision: LinkStatus) => {
      if (!targets.length || saving) return false;
      const req = requestRef.current;
      setSaving(true);
      setError("");
      const r = await callApi("/api/edition-link", {
        method: "POST",
        body: JSON.stringify({ book, decision, pairs: targets.map((p) => ({ draft_id: p.draft.questionId, old_id: p.old.questionId })) }),
      });
      setSaving(false);
      if (!r.ok) {
        setError(r.error);
        return false;
      }
      if (req !== requestRef.current) return true;
      const ids = new Set(targets.map((p) => p.id));
      setPairs((prev) => prev.map((p) => (ids.has(p.id) ? { ...p, status: decision } : p)));
      return true;
    },
    [book, saving]
  );

  const focusCard = useCallback((id: string) => {
    setActiveId(id);
    document.getElementById(`pair-${id}`)?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, []);

  const decide = useCallback(
    async (pair: EditionPair, decision: LinkStatus) => {
      setActiveId(pair.id);
      if (!(await save([pair], decision)) || decision === "PENDING") return;
      const i = visible.findIndex((p) => p.id === pair.id);
      const next = visible.slice(i + 1).find((p) => p.status === "PENDING");
      if (next) focusCard(next.id);
    },
    [save, visible, focusCard]
  );

  const pendingHere = visible.filter((p) => p.status === "PENDING");
  const approveVisible = () => {
    if (!window.confirm(`이 화면에서 아직 결정하지 않은 ${pendingHere.length}개를 모두 '같은 문제'로 기록할까요? (연결 정보만 저장됩니다)`)) return;
    save(pendingHere, "SAME");
  };

  const goPage = (p: number) => {
    setPage(p);
    setActiveId(shownIds[p * PAGE_SIZE] || "");
    document.getElementById("edition-link-top")?.scrollIntoView({ block: "start" });
  };

  // 단축키: 1 같은 문제 · 2 다른 문제 · ↑↓ 이동
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || el.isContentEditable) return;
      const i = visible.findIndex((p) => p.id === activeId);
      if (i < 0) return;
      const cur = visible[i];
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const next = visible[i + (e.key === "ArrowDown" ? 1 : -1)];
        if (next) {
          e.preventDefault();
          focusCard(next.id);
        }
      } else if (cur.status === "PENDING" && (e.key === "1" || e.key === "2")) {
        e.preventDefault();
        decide(cur, e.key === "1" ? "SAME" : "DIFFERENT");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible, activeId, decide, focusCard]);

  const chip = (on: boolean) =>
    `rounded-lg border px-3 py-1.5 text-sm font-bold ${on ? "border-indigo-700 bg-indigo-700 text-white" : "border-slate-300 bg-white text-slate-600 hover:bg-slate-50"}`;
  const sameRows = pairs.filter((p) => p.sameRow).length;
  const units = books.find((b) => b.key === book)?.units || [];

  return (
    <div id="edition-link-top" className="mx-auto max-w-[1500px] p-4 lg:p-6">
      <h1 className="text-xl font-bold text-slate-900">구판·초안 연결</h1>
      <p className="mt-1 text-sm text-slate-600">
        구판과 개정 초안에서 같은 문제로 보이는 짝입니다. 비교해 보고 같은 문제인지 정해 주세요. 구판 문항과 학생 기록은 바뀌지 않습니다.
      </p>
      <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">
        지금은 연결 정보만 저장합니다. 학생 화면·전자칠판·진도에는 반영되지 않으며, 모든 초안이 입력된 뒤에 연결을 작동시킬 예정입니다.
      </p>

      <div className="sticky top-0 z-10 -mx-4 mt-4 flex flex-col gap-2 border-b border-slate-200 bg-slate-50 px-4 py-3 lg:-mx-6 lg:px-6">
        <div className="flex flex-wrap items-center gap-2">
          <select aria-label="교재" value={book} onChange={(e) => openBook(e.target.value)} disabled={!books.length || saving} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-bold text-slate-800">
            <option value="">교재 선택</option>
            {books.map((b) => (
              <option key={b.key} value={b.key}>
                초등로지카 {b.key}
              </option>
            ))}
          </select>
          {pairs.length > 0 &&
            [0, ...units].map((u) => (
              <button key={u} type="button" aria-pressed={unit === u} className={chip(unit === u)} onClick={() => applyFilter({ unit: u })}>
                {u ? `${u}단원` : "전체 단원"}
              </button>
            ))}
        </div>
        {pairs.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            {([["PENDING", "미확인"], ["SAME", "같은 문제"], ["DIFFERENT", "다른 문제"], ["ALL", "전체"]] as const).map(([k, label]) => (
              <button key={k} type="button" aria-pressed={status === k} className={chip(status === k)} onClick={() => applyFilter({ status: k })}>
                {label} {k === "ALL" ? inUnit.length : counts[k]}
              </button>
            ))}
            <select aria-label="확인할 점" value={check} onChange={(e) => applyFilter({ check: e.target.value as CheckFilter })} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-bold text-slate-700">
              <option value="ALL">표시 상관없이 ({checkCount("ALL")})</option>
              <option value="CLEAN">표시 없음: 글과 번호가 같음 ({checkCount("CLEAN")})</option>
              {(Object.keys(FLAG_LABEL) as CheckFlag[]).map((f) => (
                <option key={f} value={f}>
                  {FLAG_LABEL[f]} ({checkCount(f)})
                </option>
              ))}
            </select>
            <button type="button" disabled={!pendingHere.length || saving} onClick={approveVisible} className="ml-auto rounded-lg border border-emerald-700 bg-white px-3 py-1.5 text-sm font-bold text-emerald-800 hover:bg-emerald-50 disabled:opacity-40">
              {saving ? "저장 중…" : `이 화면 ${pendingHere.length}개 모두 같은 문제`}
            </button>
          </div>
        )}
        {error && (
          <p role="alert" className="rounded-lg bg-rose-50 px-3 py-2 text-sm font-bold text-rose-800">
            {error}
          </p>
        )}
      </div>

      {loading && <p className="p-10 text-center text-sm font-bold text-slate-500">불러오는 중입니다…</p>}
      {!loading && !book && !error && <p className="p-10 text-center text-sm font-bold text-slate-500">확인할 교재를 골라 주세요.</p>}
      {!loading && pairs.length > 0 && (
        <>
          <p className="my-3 text-xs leading-5 text-slate-500">
            구판 {totals.old}개, 초안 {totals.draft}개 중 같은 문제로 보이는 짝 {pairs.length - sameRows}개
            {sameRows > 0 && ` (이미 같은 문항을 함께 쓰는 ${sameRows}개는 제외)`} · 단축키: 1 같은 문제, 2 다른 문제, ↑↓ 이동
          </p>
          {visible.length === 0 && <p className="p-10 text-center text-sm font-bold text-slate-500">조건에 맞는 문항이 없습니다.</p>}
          <div className="flex flex-col gap-4">
            {visible.map((p) => (
              <PairCard key={p.id} pair={p} active={p.id === activeId} saving={saving} onFocus={setActiveId} onDecide={decide} />
            ))}
          </div>
          {shownIds.length > 0 && (
            <nav aria-label="쪽 이동" className="my-6 flex items-center justify-center gap-3 text-sm font-bold text-slate-700">
              <button type="button" disabled={page === 0} onClick={() => goPage(page - 1)} className={`${chip(false)} disabled:opacity-40`}>
                이전
              </button>
              <span>
                {page + 1} / {pageCount}
              </span>
              <button type="button" disabled={page + 1 >= pageCount} onClick={() => goPage(page + 1)} className={`${chip(false)} disabled:opacity-40`}>
                다음
              </button>
            </nav>
          )}
        </>
      )}
    </div>
  );
}
