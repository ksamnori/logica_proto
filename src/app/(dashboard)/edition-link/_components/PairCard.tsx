"use client";

import { memo, useEffect, useMemo, useRef } from "react";
import { formatMathTextForWeb, getCleanUrl, safeParseOptions } from "@/app/clinic/viewer/utils";
import { formatBoardAwareText } from "@/lib/exam/boardAwareText";
import type { CheckFlag, EditionPair, EditionQuestion, LinkStatus } from "@/lib/edition-link/matchEditions";

export const FLAG_LABEL: Record<CheckFlag, string> = {
  merged: "소문항이 합쳐지거나 나뉨",
  answer: "정답이 다름",
  words: "글이 조금 다름",
  sub: "소문항 번호가 다름",
  page: "쪽이 다름",
  short: "글이 짧음 (그림 확인)",
  twin: "같은 글의 문항이 또 있음",
};

const toHtml = (raw: string) => formatBoardAwareText(raw, formatMathTextForWeb);

const MathHtml = memo(function MathHtml({ raw, className }: { raw: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => toHtml(raw), [raw]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const mj = (window as any).MathJax;
    mj?.typesetPromise?.([el])?.catch(() => {});
    return () => mj?.typesetClear?.([el]);
  }, [html]);
  return <div ref={ref} className={className} dangerouslySetInnerHTML={{ __html: html }} />;
});

export function QuestionSide({ title, tone, q, extra }: { title: string; tone: string; q: EditionQuestion; extra: string[] }) {
  const options = safeParseOptions(q.options);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2 p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs font-bold text-slate-500">
        <span className={`rounded px-2 py-0.5 ${tone}`}>{title}</span>
        <span>
          {q.page}쪽 · {q.number || "번호 없음"}번{q.sub ? ` (${q.sub})` : ""}
        </span>
      </div>
      <MathHtml raw={q.text || "(본문 없음)"} className="overflow-x-auto break-keep text-[15px] leading-7 text-slate-900" />
      {q.text2 && <MathHtml raw={q.text2} className="overflow-x-auto break-keep text-[15px] leading-7 text-slate-900" />}
      {options.length > 0 && <MathHtml raw={options.map(String).join("\n")} className="text-sm leading-6 text-slate-700" />}
      {q.images.length > 0 ? (
        q.images.map((src) => (
          // eslint-disable-next-line @next/next/no-img-element
          <img key={src} src={getCleanUrl(src)} alt={`${title} 문항 그림`} loading="lazy" className="max-h-72 max-w-full self-start rounded border border-slate-200 bg-white object-contain" />
        ))
      ) : (
        <p className="text-xs font-bold text-slate-400">등록된 그림 없음</p>
      )}
      <div className="mt-auto flex gap-2 border-t border-slate-100 pt-2 text-sm text-slate-700">
        <span className="shrink-0 font-bold text-slate-400">정답</span>
        {q.answer ? <MathHtml raw={q.answer} className="min-w-0 overflow-x-auto" /> : <span className="text-slate-400">없음</span>}
      </div>
      {extra.length > 0 && (
        <p className="text-xs leading-5 text-amber-800">
          <span className="font-bold">이쪽에만 있는 말:</span> {extra.join(", ")}
        </p>
      )}
    </div>
  );
}

interface Props {
  pair: EditionPair;
  active: boolean;
  saving: boolean;
  onFocus: (id: string) => void;
  onDecide: (pair: EditionPair, decision: LinkStatus) => void;
}

const STATUS_STYLE: Record<LinkStatus, string> = {
  PENDING: "border-slate-200",
  SAME: "border-emerald-400",
  DIFFERENT: "border-rose-300",
};

function PairCard({ pair, active, saving, onFocus, onDecide }: Props) {
  return (
    <article
      id={`pair-${pair.id}`}
      onClick={() => onFocus(pair.id)}
      className={`scroll-mt-40 rounded-xl border-2 bg-white shadow-sm ${STATUS_STYLE[pair.status]} ${active ? "ring-2 ring-indigo-500 ring-offset-2" : ""}`}
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-2">
        <span className="text-sm font-bold text-slate-700">
          {pair.draft.unit}단원 {pair.draft.page}쪽
        </span>
        {pair.flags.map((f) => (
          <span key={f} className="rounded bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-900">
            {FLAG_LABEL[f]}
          </span>
        ))}
        <div className="ml-auto flex items-center gap-2">
          {pair.status !== "PENDING" && (
            <>
              <span className={`text-sm font-bold ${pair.status === "SAME" ? "text-emerald-700" : "text-rose-700"}`}>
                {pair.status === "SAME" ? "같은 문제로 기록됨" : "다른 문제로 표시됨"}
              </span>
              <button type="button" disabled={saving} onClick={() => onDecide(pair, "PENDING")} className="rounded border border-slate-300 px-3 py-1.5 text-sm font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-40">
                되돌리기
              </button>
            </>
          )}
          {pair.status !== "DIFFERENT" && pair.status !== "SAME" && (
            <>
              <button type="button" disabled={saving} onClick={() => onDecide(pair, "DIFFERENT")} className="rounded border border-rose-300 px-3 py-1.5 text-sm font-bold text-rose-700 hover:bg-rose-50 disabled:opacity-40">
                다른 문제
              </button>
              <button type="button" disabled={saving} onClick={() => onDecide(pair, "SAME")} className="rounded bg-emerald-700 px-3 py-1.5 text-sm font-bold text-white hover:bg-emerald-800 disabled:opacity-40">
                같은 문제
              </button>
            </>
          )}
        </div>
      </header>
      <div className="flex flex-col divide-y divide-slate-100 lg:flex-row lg:divide-x lg:divide-y-0">
        <QuestionSide title="구판" tone="bg-slate-200 text-slate-700" q={pair.old} extra={pair.onlyOld} />
        <QuestionSide title="초안" tone="bg-indigo-100 text-indigo-800" q={pair.draft} extra={pair.onlyDraft} />
      </div>
    </article>
  );
}

export default memo(PairCard);
