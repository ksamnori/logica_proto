// src/app/(dashboard)/recent-questions/page.tsx
"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import {
  formatQNum,
  getCleanUrl,
} from "@/app/(dashboard)/taxonomy-editor/taxonomyUtils";
import { formatText } from "@/app/exam/step2/examUtils";
import {
  ensureAdminMathJaxLoaded,
  typesetAdminMathInElement,
} from "@/lib/mathJaxFontConfig";

type RecentQuestionCategory =
  | "AI_TWIN"
  | "AI_SIMILAR"
  | "MANUAL_CROP"
  | "MANUAL_ADD"
  | "CLONE";

type GroupFilter = "ALL" | "AI" | "CROP" | "ADDED";
type PeriodFilter = "ALL" | "TODAY" | "7D" | "30D";

interface SerializedQuestionCard {
  question_id: string;
  book_name: string;
  source_book_name: string | null;
  page: string | number | null;
  question_number: string;
  sub_num: string | number | null;
  question: string;
  question_2: string;
  options: any;
  answer: string;
  explanation: string;
  step_1_concept: string;
  step_2_approach: string;
  step_3_process: string;
  step_4_conclusion: string;
  image_url: string | null;
  image_2_url: string | null;
  answer_image_url: string | null;
  answer_image_2_url: string | null;
  image_box: any;
  image_2_box: any;
  answer_image_box: any;
  difficulty: string | null;
  taxonomy_id: string | null;
  taxonomy_name: string | null;
  is_human_verified: boolean;
  created_at: string | null;
}

interface RecentQuestionEntry {
  category: RecentQuestionCategory;
  badge_label: string;
  created_at: string | null;
  source_hint: {
    question_id: string | null;
    book_name: string | null;
    page: number | null;
    question_number: string | null;
  };
  new_question: SerializedQuestionCard;
  source_question: SerializedQuestionCard | null;
}

const CATEGORY_BADGE_STYLE: Record<RecentQuestionCategory, string> = {
  AI_TWIN: "bg-indigo-100 text-indigo-800 border-indigo-200",
  AI_SIMILAR: "bg-amber-100 text-amber-800 border-amber-200",
  MANUAL_CROP: "bg-teal-100 text-teal-800 border-teal-200",
  MANUAL_ADD: "bg-emerald-100 text-emerald-800 border-emerald-200",
  CLONE: "bg-sky-100 text-sky-800 border-sky-200",
};

function formatKstDateTime(iso?: string | null): string {
  if (!iso) return "일시 기록 없음";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("ko-KR", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatRelativeTime(iso?: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  const ms = d.getTime();
  if (Number.isNaN(ms)) return "";
  const diffSec = Math.floor((Date.now() - ms) / 1000);
  if (diffSec < 60) return "방금 전";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}분 전`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}시간 전`;
  const days = Math.floor(diffSec / 86400);
  if (days <= 30) return `${days}일 전`;
  return "";
}

function parseOptionsArray(raw: any): string[] {
  if (!raw || raw === "null" || raw === "undefined") return [];
  if (Array.isArray(raw)) {
    return raw
      .map((it) => (typeof it === "string" ? it : it?.text || ""))
      .filter(Boolean);
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed
          .map((it) => (typeof it === "string" ? it : it?.text || ""))
          .filter(Boolean);
      }
    } catch {}
  }
  return [];
}

function hasValidImgUrl(u?: string | null): boolean {
  if (!u) return false;
  const s = String(u).trim();
  return s !== "" && s !== "null" && s !== "undefined" && s !== "[]";
}

function getBoxWidthStyle(box: any): string {
  if (!box || box === "null" || box === "undefined") return "auto";
  let parsed = box;
  for (let i = 0; i < 3; i++) {
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        break;
      }
    } else {
      break;
    }
  }
  if (parsed && typeof parsed === "object" && parsed.width) {
    const n = Number(parsed.width);
    if (Number.isFinite(n) && n >= 15 && n <= 100) return `${Math.round(n)}%`;
  }
  return "auto";
}

export default function RecentQuestionsPage() {
  const router = useRouter();
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);
  const [groupFilter, setGroupFilter] = useState<GroupFilter>("ALL");
  const [periodFilter, setPeriodFilter] = useState<PeriodFilter>("ALL");
  const [bookFilter, setBookFilter] = useState<string>("ALL");
  const [searchInput, setSearchInput] = useState<string>("");
  const [debouncedSearch, setDebouncedSearch] = useState<string>("");

  const [items, setItems] = useState<RecentQuestionEntry[]>([]);
  const [counts, setCounts] = useState({ ALL: 0, AI: 0, CROP: 0, ADDED: 0 });
  const [books, setBooks] = useState<string[]>([]);
  const [totalMatched, setTotalMatched] = useState<number>(0);
  const [hasMore, setHasMore] = useState<boolean>(false);

  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isLoadingMore, setIsLoadingMore] = useState<boolean>(false);
  const [isRefreshingMath, setIsRefreshingMath] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>("");

  const [zoomImg, setZoomImg] = useState<{ url: string; caption: string } | null>(
    null
  );

  // 권한 확인 (/taxonomy-editor 또는 /twin-review 또는 /recent-questions 허용 계정)
  useEffect(() => {
    let cancelled = false;
    const checkAccess = async () => {
      const role = (
        localStorage.getItem("logica_instructor_role") || ""
      ).toUpperCase();
      const pos = localStorage.getItem("logica_instructor_position") || "";
      const tId = localStorage.getItem("logica_tenant_id") || "";

      if (!role || !tId) {
        alert("로그인 정보가 없습니다.");
        router.replace("/home");
        return;
      }

      const isStrictSA =
        role !== "TEACHER" &&
        (role === "SUPER_ADMIN" ||
          pos.includes("최고관리자") ||
          pos.includes("대장"));

      if (isStrictSA || role === "GUEST") {
        if (!cancelled) setIsAuthorized(true);
        return;
      }

      const { data } = await supabase
        .from("tenant_role_permissions")
        .select("allowed_menus")
        .eq("tenant_id", tId)
        .eq("role_name", role)
        .maybeSingle();

      if (cancelled) return;

      const menus: string[] = Array.isArray(data?.allowed_menus)
        ? data!.allowed_menus
        : [];
      const allowed =
        menus.includes("ALL") ||
        menus.includes("/recent-questions") ||
        menus.includes("/twin-review") ||
        menus.includes("/taxonomy-editor");

      if (!allowed) {
        alert(
          "⛔ 신규 생성·추가 문항 페이지 접근 권한이 없습니다. 권한 관리 페이지에서 허용해 주세요."
        );
        router.replace("/home");
        return;
      }
      setIsAuthorized(true);
    };

    void checkAccess();
    return () => {
      cancelled = true;
    };
  }, [router]);

  // 검색어 디바운스
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 220);
    return () => clearTimeout(t);
  }, [searchInput]);

  const buildAuthHeaders = async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = {};
    try {
      const { data } = await supabase.auth.getSession();
      const token = data?.session?.access_token;
      if (token) headers["Authorization"] = `Bearer ${token}`;
    } catch {}
    return headers;
  };

  const PAGE_SIZE = 40;

  const fetchRecentQuestions = useCallback(
    async (opts?: { append?: boolean; nextOffset?: number }) => {
      const append = Boolean(opts?.append);
      const targetOffset = append ? opts?.nextOffset || 0 : 0;

      if (append) setIsLoadingMore(true);
      else {
        setIsLoading(true);
        setErrorMsg("");
      }

      try {
        const headers = await buildAuthHeaders();
        const qs = new URLSearchParams({
          group: groupFilter,
          period: periodFilter,
          book: bookFilter,
          q: debouncedSearch,
          offset: String(targetOffset),
          limit: String(PAGE_SIZE),
        });

        const res = await fetch(`/api/recent-questions?${qs.toString()}`, {
          headers,
          cache: "no-store",
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.success) {
          throw new Error(
            json?.error || `목록을 불러오지 못했습니다 (HTTP ${res.status})`
          );
        }

        const fetchedItems: RecentQuestionEntry[] = Array.isArray(json.items)
          ? json.items
          : [];
        setItems((prev) => (append ? [...prev, ...fetchedItems] : fetchedItems));
        if (json.counts) setCounts(json.counts);
        if (Array.isArray(json.books)) setBooks(json.books);
        setTotalMatched(Number(json.totalMatched) || 0);
        setHasMore(Boolean(json.hasMore));
      } catch (e: any) {
        setErrorMsg(e?.message || String(e));
      } finally {
        setIsLoading(false);
        setIsLoadingMore(false);
      }
    },
    [groupFilter, periodFilter, bookFilter, debouncedSearch]
  );

  useEffect(() => {
    if (isAuthorized) {
      void fetchRecentQuestions({ append: false, nextOffset: 0 });
    }
  }, [isAuthorized, fetchRecentQuestions]);

  // MathJax 렌더링
  const runMathTypeset = useCallback(async (clearFirst = false) => {
    try {
      await ensureAdminMathJaxLoaded();
      const el = containerRef.current;
      if (!el) return;
      if (clearFirst && typeof window !== "undefined") {
        const mj = (window as any).MathJax;
        if (mj?.typesetClear) {
          try {
            mj.typesetClear([el]);
          } catch {}
        }
      }
      await typesetAdminMathInElement(el);
    } catch {}
  }, []);

  useEffect(() => {
    if (!isLoading && items.length > 0) {
      const t = setTimeout(() => {
        void runMathTypeset(false);
      }, 60);
      return () => clearTimeout(t);
    }
  }, [items, isLoading, runMathTypeset]);

  // ESC 키로 확대 이미지 닫기
  useEffect(() => {
    if (!zoomImg) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setZoomImg(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoomImg]);

  const handleForceMathRefresh = async () => {
    setIsRefreshingMath(true);
    await runMathTypeset(true);
    setTimeout(() => setIsRefreshingMath(false), 250);
  };

  const resetFilters = () => {
    setGroupFilter("ALL");
    setPeriodFilter("ALL");
    setBookFilter("ALL");
    setSearchInput("");
    setDebouncedSearch("");
  };

  const renderQuestionPanel = (
    card: SerializedQuestionCard | null,
    side: "source" | "new",
    fallbackHint?: RecentQuestionEntry["source_hint"]
  ) => {
    const isSource = side === "source";

    if (!card) {
      const hasHintMeta = Boolean(
        fallbackHint?.book_name || fallbackHint?.question_number
      );
      return (
        <div className="flex flex-col h-full bg-slate-50/70 p-4 justify-center items-center text-center min-h-[160px]">
          <span className="text-2xl mb-1.5 opacity-60">
            {hasHintMeta ? "📕" : "📄"}
          </span>
          {hasHintMeta ? (
            <>
              <p className="text-xs font-extrabold text-slate-600">
                출처 기록: {fallbackHint?.book_name || "미상"}
                {fallbackHint?.page ? ` p.${fallbackHint.page}` : ""}
                {fallbackHint?.question_number
                  ? ` #${fallbackHint.question_number}`
                  : ""}
              </p>
              <p className="text-[11px] font-medium text-slate-400 mt-1">
                DB에서 연결된 원본 문항 레코드를 찾지 못했습니다.
              </p>
            </>
          ) : (
            <>
              <p className="text-xs font-bold text-slate-500">
                연결된 원본 출처 문항이 없습니다
              </p>
              <p className="text-[11px] font-medium text-slate-400 mt-0.5">
                단독으로 새로 추가된 문항입니다.
              </p>
            </>
          )}
        </div>
      );
    }

    const qNumLabel = formatQNum(card.question_number, card.sub_num ?? undefined);
    const hasImg1 = hasValidImgUrl(card.image_url);
    const hasImg2 = hasValidImgUrl(card.image_2_url);
    const hasAnsImg = hasValidImgUrl(card.answer_image_url);
    const opts = parseOptionsArray(card.options);
    const hasStepExp = Boolean(
      card.step_1_concept ||
        card.step_2_approach ||
        card.step_3_process ||
        card.step_4_conclusion ||
        card.explanation
    );

    const captionBase = `${isSource ? "[원본]" : "[신규]"} ${card.book_name}${
      card.page ? ` p.${card.page}` : ""
    } ${qNumLabel ? `${qNumLabel}번` : ""}`;

    return (
      <div
        className={`flex flex-col h-full p-4 gap-3 ${
          isSource ? "bg-slate-50/55" : "bg-white"
        }`}
      >
        {/* 패널 상단 교재·번호 바 */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-200/80">
          <div className="flex items-center gap-1.5 flex-wrap min-w-0">
            <span
              className={`px-2 py-0.5 rounded-md text-[11px] font-extrabold shrink-0 ${
                isSource
                  ? "bg-slate-200/90 text-slate-700"
                  : "bg-indigo-600 text-white"
              }`}
            >
              {isSource ? "📘 원본 출처" : "✨ 신규 문항"}
            </span>
            <span className="text-xs font-extrabold text-slate-800 truncate max-w-[260px]">
              {card.book_name}
            </span>
            {card.page ? (
              <span className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-[11px] font-bold text-slate-600">
                p.{card.page}
              </span>
            ) : null}
            {qNumLabel ? (
              <span className="px-2 py-0.5 rounded bg-blue-50 border border-blue-200 text-[11px] font-extrabold text-blue-800">
                {qNumLabel}번
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {card.difficulty && card.difficulty !== "미지정" && (
              <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10.5px] font-bold border border-slate-200">
                난이도 {card.difficulty}
              </span>
            )}
            {card.taxonomy_id && card.taxonomy_id !== "미분류" && (
              <span
                className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 font-mono text-[10.5px] font-bold border border-slate-200"
                title={card.taxonomy_name || card.taxonomy_id}
              >
                {card.taxonomy_id}
              </span>
            )}
          </div>
        </div>

        {/* 상단 문제 발문 */}
        {card.question ? (
          <div
            className="text-[13.5px] leading-[1.85] font-semibold text-slate-800 break-keep whitespace-pre-wrap"
            dangerouslySetInnerHTML={{ __html: formatText(card.question) }}
          />
        ) : !hasImg1 && !hasImg2 ? (
          <div className="text-xs italic text-slate-400">
            (등록된 문제 텍스트가 없습니다)
          </div>
        ) : null}

        {/* 문제 이미지 1 · 2 바로 표시 */}
        {(hasImg1 || hasImg2) && (
          <div className="flex flex-col gap-2.5 items-center bg-white rounded-xl border border-slate-200 p-3 shadow-2xs">
            {hasImg1 && (
              <div className="w-full flex flex-col items-center">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={getCleanUrl(card.image_url!)}
                  alt={`${captionBase} 이미지 1`}
                  onClick={() =>
                    setZoomImg({
                      url: getCleanUrl(card.image_url!),
                      caption: captionBase,
                    })
                  }
                  style={{ width: getBoxWidthStyle(card.image_box) }}
                  className="max-w-full max-h-[300px] object-contain cursor-zoom-in hover:opacity-95 transition-opacity"
                  title="클릭하면 원본 크기로 확대합니다"
                />
              </div>
            )}
            {hasImg2 && (
              <div className="w-full flex flex-col items-center pt-1 border-t border-dashed border-slate-200">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={getCleanUrl(card.image_2_url!)}
                  alt={`${captionBase} 이미지 2`}
                  onClick={() =>
                    setZoomImg({
                      url: getCleanUrl(card.image_2_url!),
                      caption: `${captionBase} (보조 이미지)`,
                    })
                  }
                  style={{ width: getBoxWidthStyle(card.image_2_box) }}
                  className="max-w-full max-h-[260px] object-contain cursor-zoom-in hover:opacity-95 transition-opacity"
                  title="클릭하면 원본 크기로 확대합니다"
                />
              </div>
            )}
          </div>
        )}

        {/* 하단 추가 발문 (question_2) */}
        {card.question_2 ? (
          <div
            className="text-[13.5px] leading-[1.85] font-semibold text-slate-800 break-keep whitespace-pre-wrap"
            dangerouslySetInnerHTML={{ __html: formatText(card.question_2) }}
          />
        ) : null}

        {/* 객관식 보기 */}
        {opts.length > 0 && (
          <ul className="space-y-1 pl-1 text-[13px] font-medium text-slate-700">
            {opts.map((opt, oi) => (
              <li key={oi} className="flex items-start gap-1.5">
                <span className="text-slate-500 font-bold shrink-0">
                  {"①②③④⑤⑥⑦⑧⑨⑩"[oi] || `${oi + 1})`}
                </span>
                <span
                  dangerouslySetInnerHTML={{ __html: formatText(String(opt)) }}
                />
              </li>
            ))}
          </ul>
        )}

        {/* 하단 정답 & 접이식 해설 */}
        <div className="mt-auto pt-2 border-t border-dashed border-slate-200 flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[11px] font-extrabold shrink-0">
                정답
              </span>
              {card.answer ? (
                <span
                  className="text-[13px] font-extrabold text-emerald-900 break-all"
                  dangerouslySetInnerHTML={{ __html: formatText(card.answer) }}
                />
              ) : (
                <span className="text-xs text-slate-400 italic">미입력</span>
              )}
            </div>

            {!isSource && hasStepExp && (
              <details className="w-full mt-0.5 group">
                <summary className="text-[11.5px] font-bold text-indigo-600 hover:text-indigo-800 cursor-pointer select-none">
                  ▶ 해설 보기
                </summary>
                <div className="mt-2 p-2.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5 text-xs text-slate-700 leading-relaxed">
                  {card.step_1_concept && (
                    <div>
                      <b className="text-indigo-700 mr-1.5">[개념]</b>
                      <span
                        dangerouslySetInnerHTML={{
                          __html: formatText(card.step_1_concept),
                        }}
                      />
                    </div>
                  )}
                  {card.step_2_approach && (
                    <div>
                      <b className="text-indigo-700 mr-1.5">[접근]</b>
                      <span
                        dangerouslySetInnerHTML={{
                          __html: formatText(card.step_2_approach),
                        }}
                      />
                    </div>
                  )}
                  {card.step_3_process && (
                    <div className="whitespace-pre-wrap">
                      <b className="text-indigo-700 mr-1.5">[과정]</b>
                      <span
                        dangerouslySetInnerHTML={{
                          __html: formatText(card.step_3_process),
                        }}
                      />
                    </div>
                  )}
                  {card.step_4_conclusion && (
                    <div>
                      <b className="text-rose-700 mr-1.5">[결론]</b>
                      <span
                        dangerouslySetInnerHTML={{
                          __html: formatText(card.step_4_conclusion),
                        }}
                      />
                    </div>
                  )}
                  {!card.step_1_concept &&
                    !card.step_3_process &&
                    card.explanation && (
                      <div
                        className="whitespace-pre-wrap"
                        dangerouslySetInnerHTML={{
                          __html: formatText(card.explanation),
                        }}
                      />
                    )}
                </div>
              </details>
            )}
          </div>

          {hasAnsImg && (
            <div className="p-2 rounded-lg bg-emerald-50/50 border border-emerald-200 flex justify-center">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={getCleanUrl(card.answer_image_url!)}
                alt={`${captionBase} 정답 이미지`}
                onClick={() =>
                  setZoomImg({
                    url: getCleanUrl(card.answer_image_url!),
                    caption: `${captionBase} (정답/해설 이미지)`,
                  })
                }
                className="max-h-40 object-contain cursor-zoom-in"
              />
            </div>
          )}
        </div>
      </div>
    );
  };

  if (isAuthorized === null) {
    return (
      <div className="h-full flex items-center justify-center text-slate-400 font-bold text-sm">
        접근 권한을 확인하고 있습니다...
      </div>
    );
  }

  const hasActiveFilter =
    groupFilter !== "ALL" ||
    periodFilter !== "ALL" ||
    bookFilter !== "ALL" ||
    Boolean(searchInput.trim());

  return (
    <div
      ref={containerRef}
      className="flex flex-col h-full bg-slate-50 p-4 lg:p-6 overflow-hidden gap-3.5"
    >
      {/* 상단 헤더 & 심플 필터 바 (우측 상단 플로팅 헤더 영역 비움 처리) */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-sm shrink-0 flex flex-col gap-3">
        {/* 1단: 타이틀 영역 (우측은 글로벌 플로팅 바가 위치하므로 비워 둠) */}
        <div className="flex items-center gap-3 min-h-[46px] pr-60 xl:pr-80">
          <div className="w-10 h-10 rounded-xl bg-indigo-50 border border-indigo-200 flex items-center justify-center text-xl shrink-0">
            🆕
          </div>
          <div className="min-w-0">
            <h1 className="text-lg font-extrabold text-slate-900 tracking-tight flex items-center gap-2 flex-wrap">
              <span>신규 생성 · 추가 문항 모아보기</span>
              <span className="px-2.5 py-0.5 rounded-full text-xs font-extrabold bg-indigo-50 text-indigo-700 border border-indigo-200">
                {totalMatched.toLocaleString()}문항
              </span>
            </h1>
            <p className="text-xs font-medium text-slate-500 mt-0.5">
              새로 생성(AI 쌍둥이·유사 / 직접 잘라 넣기)하거나 직접 추가·복제한 문항을 왼쪽 원본 출처 문제(텍스트·이미지)와 바로 나란히 비교합니다.
            </p>
          </div>
        </div>

        {/* 2단(플로팅 바 하단 안전 영역): 좌측 유형·기간 필터 / 우측 검색·액션 버튼 */}
        <div className="flex flex-col gap-2 pt-3 border-t border-slate-100">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: "ALL", label: "전체", count: counts.ALL },
                  { id: "AI", label: "🤖 AI 생성", count: counts.AI },
                  { id: "CROP", label: "✂️ 직접 잘라 넣음", count: counts.CROP },
                  { id: "ADDED", label: "➕ 직접 추가·복제", count: counts.ADDED },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setGroupFilter(tab.id)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-extrabold transition-all cursor-pointer flex items-center gap-1.5 border ${
                    groupFilter === tab.id
                      ? "bg-indigo-600 text-white border-indigo-600 shadow-2xs"
                      : "bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200"
                  }`}
                >
                  <span>{tab.label}</span>
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-[10.5px] ${
                      groupFilter === tab.id
                        ? "bg-white/20 text-white"
                        : "bg-white text-slate-500 border border-slate-200"
                    }`}
                  >
                    {tab.count.toLocaleString()}
                  </span>
                </button>
              ))}

              <div className="h-5 w-px bg-slate-200 mx-1 hidden sm:block" />

              {(
                [
                  { id: "ALL", label: "전체 기간" },
                  { id: "TODAY", label: "오늘" },
                  { id: "7D", label: "최근 7일" },
                  { id: "30D", label: "최근 30일" },
                ] as const
              ).map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setPeriodFilter(p.id)}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                    periodFilter === p.id
                      ? "bg-slate-800 text-white"
                      : "bg-slate-100 hover:bg-slate-200 text-slate-600"
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1.5 flex-wrap">
              <Link
                href="/taxonomy-editor"
                className="px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 transition-colors whitespace-nowrap"
              >
                ⚙️ 문제 교정 ↗
              </Link>
              <Link
                href="/twin-review"
                className="px-3 py-1.5 rounded-xl text-xs font-bold bg-fuchsia-50 hover:bg-fuchsia-100 text-fuchsia-700 border border-fuchsia-200 transition-colors whitespace-nowrap"
              >
                👯 쌍둥이 검수 ↗
              </Link>
              <button
                type="button"
                onClick={() => void handleForceMathRefresh()}
                disabled={isRefreshingMath}
                className="px-3 py-1.5 rounded-xl text-xs font-bold bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
                title="수식이 깨져 보일 때 전체 수식을 다시 렌더링합니다"
              >
                {isRefreshingMath ? "⏳ 수식 갱신 중..." : "🔄 수식 새로고침"}
              </button>
              <button
                type="button"
                disabled={isLoading}
                onClick={() =>
                  void fetchRecentQuestions({ append: false, nextOffset: 0 })
                }
                className="px-3.5 py-1.5 rounded-xl text-xs font-extrabold bg-brand hover:bg-blue-900 text-white shadow-sm transition-colors cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                {isLoading ? "불러오는 중..." : "🔄 목록 새로고침"}
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={bookFilter}
              onChange={(e) => setBookFilter(e.target.value)}
              className="px-2.5 py-1.5 text-xs font-bold bg-white border border-slate-300 rounded-xl outline-none focus:border-brand max-w-[260px]"
            >
              <option value="ALL">📚 전체 출처 · 저장 교재</option>
              {books.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>

            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="🔍 교재명, 문제 텍스트, 정답, 번호 검색..."
              className="w-64 sm:w-80 px-3 py-1.5 text-xs font-bold bg-slate-50 border border-slate-300 rounded-xl outline-none focus:bg-white focus:border-brand"
            />

            {hasActiveFilter && (
              <button
                type="button"
                onClick={resetFilters}
                className="px-2.5 py-1.5 rounded-xl text-xs font-bold text-rose-600 bg-rose-50 hover:bg-rose-100 border border-rose-200 cursor-pointer"
              >
                초기화
              </button>
            )}
          </div>
        </div>
      </div>

      {errorMsg && (
        <div className="bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold px-4 py-3 rounded-xl shrink-0">
          ⚠️ {errorMsg}
        </div>
      )}

      {/* 본문 스크롤 리스트: 좌측 원본 출처 문항 / 우측 신규 생성·추가 문항 나란히 대조 */}
      <div className="flex-1 overflow-y-auto custom-scroll pr-1 space-y-4">
        {isLoading ? (
          <div className="h-64 bg-white border border-slate-200 rounded-2xl flex flex-col items-center justify-center gap-2 text-slate-500 font-bold text-sm">
            <span className="w-6 h-6 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
            <span>새로 생성·추가된 문항과 원본 출처를 불러오는 중입니다...</span>
          </div>
        ) : items.length === 0 ? (
          <div className="h-64 bg-white border border-slate-200 rounded-2xl flex flex-col items-center justify-center gap-2 text-slate-400">
            <span className="text-3xl">📭</span>
            <p className="text-sm font-extrabold text-slate-600">
              조건에 해당하는 신규 생성 · 추가 문항이 없습니다.
            </p>
            {hasActiveFilter && (
              <button
                type="button"
                onClick={resetFilters}
                className="mt-1 px-3.5 py-1.5 rounded-xl text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
              >
                필터 초기화하기
              </button>
            )}
          </div>
        ) : (
          <>
            {items.map((entry, idx) => {
              const newQ = entry.new_question;
              const srcQ = entry.source_question;
              const relTime = formatRelativeTime(entry.created_at);
              const srcTitle =
                srcQ?.book_name || entry.source_hint.book_name || null;
              const srcPage = srcQ?.page ?? entry.source_hint.page;
              const srcNum = srcQ
                ? formatQNum(srcQ.question_number, srcQ.sub_num ?? undefined)
                : entry.source_hint.question_number;

              return (
                <div
                  key={newQ.question_id}
                  className="bg-white border border-slate-200 hover:border-indigo-300 rounded-2xl shadow-sm overflow-hidden transition-colors"
                >
                  {/* 카드 상단 메타 바 */}
                  <div className="px-4 py-2.5 bg-slate-100/80 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono text-[11px] font-extrabold text-slate-400">
                        #{idx + 1}
                      </span>
                      <span
                        className={`px-2.5 py-0.5 rounded-lg border text-[11.5px] font-extrabold ${
                          CATEGORY_BADGE_STYLE[entry.category]
                        }`}
                      >
                        {entry.badge_label}
                      </span>
                      <span
                        className="text-[11.5px] font-bold text-slate-600"
                        title={formatKstDateTime(entry.created_at)}
                      >
                        🕒 {formatKstDateTime(entry.created_at)}
                        {relTime ? (
                          <span className="ml-1 text-indigo-600 font-extrabold">
                            ({relTime})
                          </span>
                        ) : null}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 text-[11.5px] font-bold text-slate-600 flex-wrap">
                      {srcTitle ? (
                        <>
                          <span className="text-slate-500">
                            출처: <b className="text-slate-800">{srcTitle}</b>
                            {srcPage ? ` p.${srcPage}` : ""}
                            {srcNum ? ` ${srcNum}번` : ""}
                          </span>
                          <span className="text-slate-400">➔</span>
                        </>
                      ) : null}
                      <span>
                        저장:{" "}
                        <b className="text-indigo-700">{newQ.book_name}</b>
                        {newQ.question_number
                          ? ` ${formatQNum(
                              newQ.question_number,
                              newQ.sub_num ?? undefined
                            )}번`
                          : ""}
                      </span>
                    </div>
                  </div>

                  {/* 좌측 원본 출처 문제 vs 우측 새로 생성·추가된 문제 1:1 비교 */}
                  <div className="grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
                    {renderQuestionPanel(srcQ, "source", entry.source_hint)}
                    {renderQuestionPanel(newQ, "new")}
                  </div>
                </div>
              );
            })}

            {hasMore && (
              <div className="py-4 flex justify-center">
                <button
                  type="button"
                  disabled={isLoadingMore}
                  onClick={() =>
                    void fetchRecentQuestions({
                      append: true,
                      nextOffset: items.length,
                    })
                  }
                  className="px-6 py-2.5 rounded-xl bg-white hover:bg-indigo-50 text-indigo-700 border border-indigo-200 text-xs font-extrabold shadow-sm transition-colors cursor-pointer disabled:opacity-50"
                >
                  {isLoadingMore
                    ? "⏳ 추가 문항 불러오는 중..."
                    : `👇 이전 생성·추가 문항 더 보기 (${items.length} / ${totalMatched}건)`}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {/* 이미지 클릭 시 원본 확대 모달 */}
      {zoomImg && (
        <div
          onClick={() => setZoomImg(null)}
          className="fixed inset-0 z-50 bg-slate-900/75 backdrop-blur-xs flex flex-col items-center justify-center p-6 cursor-zoom-out"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl p-4 max-w-5xl max-h-[88vh] flex flex-col gap-3 shadow-2xl cursor-default"
          >
            <div className="flex items-center justify-between gap-4 border-b border-slate-100 pb-2">
              <span className="text-xs font-extrabold text-slate-700">
                🔍 {zoomImg.caption}
              </span>
              <button
                type="button"
                onClick={() => setZoomImg(null)}
                className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 cursor-pointer"
              >
                닫기 ✕
              </button>
            </div>
            <div className="overflow-auto flex items-center justify-center p-2">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={zoomImg.url}
                alt={zoomImg.caption}
                className="max-w-full max-h-[75vh] object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
