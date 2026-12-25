"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { getCleanUrl } from "@/app/clinic/viewer/utils";
import { QuestionSide } from "@/app/(dashboard)/edition-link/_components/PairCard";
import { callApi, loadMathJax } from "@/lib/edition-link/reviewClient";
import { compareImages, type ImageVerdict } from "@/lib/draft-merge/imageCompare";
import type { MergePlan, MergeReason } from "@/lib/draft-merge/planMerge";

const PAGE_SIZE = 20;
const COMPARE_AT_ONCE = 6;

const REASON_LABEL: Record<MergeReason, string> = {
  answer: "정답이 다름",
  words: "글이 조금 다름",
  options: "보기가 다름",
  merged: "소문항이 합쳐지거나 나뉨",
  sub: "소문항 번호가 다름",
  imageOneSide: "그림 개수가 다름",
  imageDiff: "그림이 다름",
  bothUsed: "둘 다 구판에서 쓰거나 잠김",
  taxonomy: "검수한 분류가 서로 다름",
};

type Tab = "AUTO" | "CHECK";
type Verdicts = Record<string, ImageVerdict>;

const reasonsOf = (p: MergePlan, v: Verdicts): MergeReason[] =>
  p.image === "COMPARE" && v[p.id] && v[p.id] !== "SAME" ? [...p.reasons, "imageDiff"] : p.reasons;

async function compareAll(p: MergePlan): Promise<ImageVerdict> {
  for (let i = 0; i < p.max.images.length; i++) {
    const r = await compareImages(getCleanUrl(p.max.images[i]), getCleanUrl(p.pro.images[i]));
    if (r !== "SAME") return r;
  }
  return "SAME";
}

const PlanCard = memo(function PlanCard({ plan, verdict }: { plan: MergePlan; verdict?: ImageVerdict }) {
  const reasons = reasonsOf(plan, verdict ? { [plan.id]: verdict } : {});
  const t = plan.taxonomy;
  const result = [
    `${plan.keep} 문항을 남기고 두 교재가 함께 씁니다.`,
    !plan.answerFrom && plan.max.answer === "" && plan.pro.answer && "MAX에 없던 정답이 채워집니다.",
    !plan.answerFrom && plan.pro.answer === "" && plan.max.answer && "PRO에 없던 정답이 채워집니다.",
    plan.answerFrom && `정답은 ${plan.answerFrom}에서 가져옵니다.`,
    plan.twins === "KEEP" && "쌍둥이·유사 문제를 PRO와 MAX가 함께 씁니다.",
    plan.twins === "MOVE" && "합쳐지는 쪽의 쌍둥이·유사 문제를 옮깁니다.",
    plan.image === "COMPARE" && verdict === "SAME" && `그림은 같고 바탕색 등만 다릅니다. ${plan.keep} 그림이 남습니다.`,
  ].filter(Boolean);
  return (
    <article className="rounded-xl border border-slate-200 bg-white shadow-sm">
      <header className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-2">
        <span className="text-sm font-bold text-slate-700">{plan.max.unit}단원</span>
        {reasons.map((r) => (
          <span key={r} className="rounded bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-900">
            {r === "imageDiff" && verdict === "UNKNOWN" ? "그림을 비교하지 못함" : REASON_LABEL[r]}
          </span>
        ))}
        {t.undecided && <span className="rounded bg-sky-100 px-2 py-0.5 text-xs font-bold text-sky-900">분류 검수 필요</span>}
      </header>
      <div className="flex flex-col divide-y divide-slate-100 lg:flex-row lg:divide-x lg:divide-y-0">
        <QuestionSide title="MAX" tone="bg-violet-100 text-violet-800" q={plan.max} extra={plan.onlyMax} />
        <QuestionSide title="PRO" tone="bg-sky-100 text-sky-800" q={plan.pro} extra={plan.onlyPro} />
      </div>
      <footer className="border-t border-slate-100 bg-slate-50 px-4 py-3 text-sm leading-6 text-slate-700">
        <p>
          <span className="font-bold text-slate-900">{reasons.length ? "같은 문제로 확인되면: " : "합친 결과: "}</span>
          {result.join(" ")}
        </p>
        {(t.max !== t.pro || t.undecided) && (
          <p className="text-xs leading-5 text-slate-600">
            분류: MAX {t.max} / PRO {t.pro} → {t.from} 분류를 {t.undecided ? "임시로 " : ""}씁니다.
          </p>
        )}
        {plan.difficulty.max !== plan.difficulty.pro && (
          <p className="text-xs leading-5 text-slate-600">
            난이도: MAX {plan.difficulty.max || "없음"} / PRO {plan.difficulty.pro || "없음"} → {t.from} 난이도를 씁니다.
          </p>
        )}
      </footer>
    </article>
  );
});

export default function DraftMergePreview() {
  const [books, setBooks] = useState<string[]>([]);
  const [book, setBook] = useState("");
  const [plans, setPlans] = useState<MergePlan[]>([]);
  const [totals, setTotals] = useState({ max: 0, pro: 0, shared: 0 });
  const [verdicts, setVerdicts] = useState<Verdicts>({});
  const [tab, setTab] = useState<Tab>("AUTO");
  const [reason, setReason] = useState<MergeReason | "ALL">("ALL");
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const requestRef = useRef(0);

  useEffect(() => {
    loadMathJax();
    callApi("/api/draft-merge").then((r) => {
      setLoading(false);
      if (!r.ok) return setError(r.error);
      setBooks(r.body.books);
    });
    return () => {
      requestRef.current = -1;
    };
  }, []);

  const openBook = async (key: string) => {
    const req = ++requestRef.current;
    setBook(key);
    setPlans([]);
    setVerdicts({});
    setReason("ALL");
    setPage(0);
    setError("");
    if (!key) return setLoading(false);
    setLoading(true);
    const r = await callApi(`/api/draft-merge?book=${encodeURIComponent(key)}`);
    if (req !== requestRef.current) return;
    setLoading(false);
    if (!r.ok) return setError(r.error);
    const list: MergePlan[] = r.body.plans;
    setPlans(list);
    setTotals(r.body.totals);

    const queue = list.filter((p) => p.image === "COMPARE");
    let next = 0;
    await Promise.all(
      Array.from({ length: COMPARE_AT_ONCE }, async () => {
        while (next < queue.length && req === requestRef.current) {
          const p = queue[next++];
          const v = await compareAll(p);
          if (req === requestRef.current) setVerdicts((prev) => ({ ...prev, [p.id]: v }));
        }
      })
    );
  };

  const toCompare = useMemo(() => plans.filter((p) => p.image === "COMPARE").length, [plans]);
  const compared = Object.keys(verdicts).length;
  const comparing = compared < toCompare;
  // 그림 비교가 끝나지 않은 문항은 어느 쪽인지 정해지지 않아 목록에 넣지 않습니다
  const groups = useMemo(() => {
    const auto: MergePlan[] = [];
    const check: MergePlan[] = [];
    for (const p of plans) {
      if (reasonsOf(p, verdicts).length) check.push(p);
      else if (p.image !== "COMPARE" || verdicts[p.id]) auto.push(p);
    }
    return { AUTO: auto, CHECK: check };
  }, [plans, verdicts]);

  const list = groups[tab].filter((p) => tab === "AUTO" || reason === "ALL" || reasonsOf(p, verdicts).includes(reason));
  const pageCount = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  const current = Math.min(page, pageCount - 1);
  const visible = list.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE);
  const goPage = (p: number) => {
    setPage(p);
    document.getElementById("draft-merge-top")?.scrollIntoView({ block: "start" });
  };
  const chip = (on: boolean) =>
    `rounded-lg border px-3 py-1.5 text-sm font-bold ${on ? "border-indigo-700 bg-indigo-700 text-white" : "border-slate-300 bg-white text-slate-600 hover:bg-slate-50"}`;
  const same = totals.shared + plans.length;

  return (
    <div id="draft-merge-top" className="mx-auto max-w-[1500px] p-4 lg:p-6">
      <h1 className="text-xl font-bold text-slate-900">MAX·PRO 합치기 미리보기</h1>
      <p className="mt-1 text-sm text-slate-600">
        두 초안에 따로 들어 있는 같은 문제를 합치면 어떻게 되는지 보여 줍니다. 보기만 하는 화면이라 아무것도 바뀌지 않습니다.
      </p>

      <div className="sticky top-0 z-10 -mx-4 mt-4 flex flex-wrap items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-3 lg:-mx-6 lg:px-6">
        <select aria-label="교재" value={book} onChange={(e) => openBook(e.target.value)} disabled={!books.length} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-bold text-slate-800">
          <option value="">교재 선택</option>
          {books.map((b) => (
            <option key={b} value={b}>
              초등로지카 {b}
            </option>
          ))}
        </select>
        {plans.length > 0 && (
          <>
            {([["AUTO", "자동으로 합침"], ["CHECK", "사람이 확인"]] as const).map(([k, label]) => (
              <button
                key={k}
                type="button"
                aria-pressed={tab === k}
                className={chip(tab === k)}
                onClick={() => {
                  setTab(k);
                  setPage(0);
                }}
              >
                {label} {groups[k].length}
              </button>
            ))}
            {tab === "CHECK" && (
              <select
                aria-label="확인할 이유"
                value={reason}
                onChange={(e) => {
                  setReason(e.target.value as MergeReason | "ALL");
                  setPage(0);
                }}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-bold text-slate-700"
              >
                <option value="ALL">모든 이유</option>
                {(Object.keys(REASON_LABEL) as MergeReason[]).map((r) => (
                  <option key={r} value={r}>
                    {REASON_LABEL[r]} ({groups.CHECK.filter((p) => reasonsOf(p, verdicts).includes(r)).length})
                  </option>
                ))}
              </select>
            )}
            {comparing && (
              <span role="status" className="text-sm font-bold text-indigo-800">
                그림 비교 중 {compared} / {toCompare}
              </span>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="w-full rounded-lg bg-rose-50 px-3 py-2 text-sm font-bold text-rose-800">
            {error}
          </p>
        )}
      </div>

      {loading && <p className="p-10 text-center text-sm font-bold text-slate-500">불러오는 중입니다…</p>}
      {!loading && !book && !error && <p className="p-10 text-center text-sm font-bold text-slate-500">미리 볼 교재를 골라 주세요.</p>}
      {!loading && plans.length > 0 && (
        <>
          <p className="my-3 text-xs leading-5 text-slate-500">
            MAX {totals.max}개, PRO {totals.pro}개 · 이미 함께 쓰는 문항 {totals.shared}개 · 새로 합칠 짝 {plans.length}개 · MAX에만 있음 {totals.max - same}개 · PRO에만 있음 {totals.pro - same}개
          </p>
          {visible.length === 0 && (
            <p className="p-10 text-center text-sm font-bold text-slate-500">{comparing ? "그림을 비교하고 있습니다…" : "해당하는 문항이 없습니다."}</p>
          )}
          <div className="flex flex-col gap-4">
            {visible.map((p) => (
              <PlanCard key={p.id} plan={p} verdict={verdicts[p.id]} />
            ))}
          </div>
          {list.length > 0 && (
            <nav aria-label="쪽 이동" className="my-6 flex items-center justify-center gap-3 text-sm font-bold text-slate-700">
              <button type="button" disabled={current === 0} onClick={() => goPage(current - 1)} className={`${chip(false)} disabled:opacity-40`}>
                이전
              </button>
              <span>
                {current + 1} / {pageCount}
              </span>
              <button type="button" disabled={current + 1 >= pageCount} onClick={() => goPage(current + 1)} className={`${chip(false)} disabled:opacity-40`}>
                다음
              </button>
            </nav>
          )}
        </>
      )}
    </div>
  );
}
