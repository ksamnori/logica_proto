// src/app/(dashboard)/question-edit-history/page.tsx
"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";

interface AuditFieldDiff {
  field: string;
  label: string;
  before: any;
  after: any;
}

interface AuditQuestionSnapshot {
  book_name: string | null;
  source_book_name?: string | null;
  page_number: string | number | null;
  question_number: string | null;
  sub_num: number | null;
  taxonomy_id: string | null;
  taxonomy_name: string | null;
  difficulty: string | null;
  content_locked: boolean;
}

interface AuditLogItem {
  log_id: number;
  question_id: string;
  change_kind: string;
  action_label: string;
  changed_at: string;
  changed_by_display: string;
  reason: string;
  actor: {
    id: string | null;
    name: string;
    role: string;
    position: string;
    role_display: string;
    tenant_id: string | null;
    tenant_name: string;
  };
  source: {
    screen: string;
    label: string;
  };
  question_snapshot: AuditQuestionSnapshot | null;
  diffs: AuditFieldDiff[];
  has_deleted_backup: boolean;
  reverted_at: string | null;
  reverted_by: string | null;
  admin_memo: string | null;
}

interface AuditFacets {
  actors: string[];
  tenants: Array<{ id: string; name: string }>;
  screens: Array<{ screen: string; label: string }>;
  kinds: string[];
}

const CHANGE_KIND_META: Record<
  string,
  { label: string; badgeClass: string }
> = {
  QUESTION_EDIT: {
    label: "문항·해설 수정",
    badgeClass: "bg-blue-50 text-blue-700 border-blue-200",
  },
  IMAGE_EDIT: {
    label: "이미지 변경·삭제",
    badgeClass: "bg-amber-50 text-amber-800 border-amber-200",
  },
  TAXONOMY_EDIT: {
    label: "분류체계 변경",
    badgeClass: "bg-indigo-50 text-indigo-700 border-indigo-200",
  },
  LATEX_AI_FIX: {
    label: "AI 수식 교정",
    badgeClass: "bg-violet-50 text-violet-700 border-violet-200",
  },
  QUESTION_CREATE: {
    label: "새 문항 추가",
    badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  QUESTION_CLONE: {
    label: "타 교재 복제",
    badgeClass: "bg-teal-50 text-teal-700 border-teal-200",
  },
  TWIN_CREATE: {
    label: "쌍둥이·유사 생성",
    badgeClass: "bg-purple-50 text-purple-700 border-purple-200",
  },
  TWIN_VERIFY: {
    label: "쌍둥이·유사 검수",
    badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  QUESTION_HIDE: {
    label: "출제 숨김 보관",
    badgeClass: "bg-orange-50 text-orange-700 border-orange-200",
  },
  QUESTION_DELETE: {
    label: "문항 완전 삭제",
    badgeClass: "bg-rose-50 text-rose-700 border-rose-200",
  },
  BOOK_RENAME: {
    label: "교재명 일괄 변경",
    badgeClass: "bg-slate-100 text-slate-700 border-slate-300",
  },
  DISPUTE_RESOLVE: {
    label: "오류 제보 정정",
    badgeClass: "bg-cyan-50 text-cyan-800 border-cyan-200",
  },
  REVISION_CREATE: {
    label: "개편 문항 생성",
    badgeClass: "bg-sky-50 text-sky-700 border-sky-200",
  },
  BULK_UPLOAD: {
    label: "일괄 업로드 반영",
    badgeClass: "bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200",
  },
  CONTENT_CORRECTION: {
    label: "잠금 문항 정정",
    badgeClass: "bg-blue-50 text-blue-700 border-blue-200",
  },
  IMAGE_SWAP: {
    label: "이미지 교체",
    badgeClass: "bg-amber-50 text-amber-800 border-amber-200",
  },
};

function formatKstDateTime(iso?: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString("ko-KR", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function isImageField(field: string): boolean {
  return (
    field === "image_url" ||
    field === "image_2_url" ||
    field === "answer_image_url" ||
    field === "answer_image_2_url"
  );
}

function resolvePublicImageUrl(raw: any): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return trimmed;
  }
  const base =
    process.env.NEXT_PUBLIC_SUPABASE_URL || "https://kfwlmbwornivkrvoeqdh.supabase.co";
  const cleanRel = trimmed.replace(/^\/+/, "").replace(/^question_images\//, "");
  return `${base.replace(/\/+$/, "")}/storage/v1/object/public/question_images/${cleanRel}`;
}

function formatDiffValueText(val: any): string {
  if (val === null || val === undefined || val === "") return "(비어 있음)";
  if (typeof val === "boolean") return val ? "예 (true)" : "아니오 (false)";
  if (typeof val === "object") {
    try {
      return JSON.stringify(val, null, 2);
    } catch {
      return String(val);
    }
  }
  return String(val);
}

function formatQuestionBadge(snap: AuditQuestionSnapshot | null): string {
  if (!snap) return "개별 문항 정보 없음";
  const parts: string[] = [];
  if (snap.book_name) parts.push(snap.book_name);
  if (snap.page_number) parts.push(`p.${snap.page_number}`);
  if (snap.question_number) {
    const sub = Number(snap.sub_num || 0);
    parts.push(sub > 0 ? `${snap.question_number}-(${sub})` : `${snap.question_number}번`);
  }
  return parts.join(" · ") || "문항";
}

export default function QuestionEditHistoryPage() {
  const router = useRouter();

  const [isLoading, setIsLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [canManage, setCanManage] = useState(false); // 최고관리자만 true
  const [items, setItems] = useState<AuditLogItem[]>([]);
  const [totalMatched, setTotalMatched] = useState(0);
  const [facets, setFacets] = useState<AuditFacets>({
    actors: [],
    tenants: [],
    screens: [],
    kinds: [],
  });

  // 필터 상태
  const [searchText, setSearchText] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [kindFilter, setKindFilter] = useState("ALL");
  const [screenFilter, setScreenFilter] = useState("ALL");
  const [tenantFilter, setTenantFilter] = useState("ALL");
  const [actorFilter, setActorFilter] = useState("ALL");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  // 선택 상세 & 최고관리자 전용 액션 상태
  const [selectedLogId, setSelectedLogId] = useState<number | null>(null);
  const [checkedIds, setCheckedIds] = useState<number[]>([]);
  const [renderMathPreview, setRenderMathPreview] = useState(false);
  const [memoDraft, setMemoDraft] = useState("");
  const [isMutating, setIsMutating] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchText.trim()), 260);
    return () => clearTimeout(t);
  }, [searchText]);

  const buildHeaders = useCallback(async () => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const { data } = await supabase.auth.getSession();
    if (data.session?.access_token) {
      headers["Authorization"] = `Bearer ${data.session.access_token}`;
    }
    return headers;
  }, []);

  const fetchLogs = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const headers = await buildHeaders();
      const params = new URLSearchParams();
      if (debouncedSearch) params.set("q", debouncedSearch);
      if (kindFilter !== "ALL") params.set("kind", kindFilter);
      if (screenFilter !== "ALL") params.set("screen", screenFilter);
      if (tenantFilter !== "ALL") params.set("tenant", tenantFilter);
      if (actorFilter !== "ALL") params.set("actor", actorFilter);
      if (dateFrom) params.set("dateFrom", dateFrom);
      if (dateTo) params.set("dateTo", dateTo);
      params.set("limit", "200");

      const res = await fetch(`/api/question-audit-logs?${params.toString()}`, {
        method: "GET",
        headers,
        cache: "no-store",
      });
      const json = await res.json().catch(() => null);
      if (res.status === 403) {
        alert(json?.error || "⛔ 문항 수정 이력 열람 권한이 없습니다.");
        router.replace("/home");
        return;
      }
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `이력 조회 실패 (HTTP ${res.status})`);
      }

      const loadedItems: AuditLogItem[] = Array.isArray(json.items) ? json.items : [];
      setCanManage(Boolean(json.canManage));
      setItems(loadedItems);
      setTotalMatched(Number(json.totalMatched || loadedItems.length));
      if (json.facets) setFacets(json.facets);
      setCheckedIds([]);

      setSelectedLogId((prev) => {
        if (prev && loadedItems.some((it) => it.log_id === prev)) return prev;
        return loadedItems.length > 0 ? loadedItems[0].log_id : null;
      });
    } catch (e: any) {
      setErrorMsg(e?.message || "수정 이력을 불러오지 못했습니다.");
    } finally {
      setIsLoading(false);
    }
  }, [
    actorFilter,
    buildHeaders,
    dateFrom,
    dateTo,
    debouncedSearch,
    kindFilter,
    router,
    screenFilter,
    tenantFilter,
  ]);

  useEffect(() => {
    void fetchLogs();
  }, [fetchLogs]);

  const selectedItem = useMemo(
    () => items.find((it) => it.log_id === selectedLogId) || null,
    [items, selectedLogId]
  );

  useEffect(() => {
    setMemoDraft(selectedItem?.admin_memo || "");
  }, [selectedItem?.log_id, selectedItem?.admin_memo]);

  // MathJax 로드 및 선택 시 렌더링
  useEffect(() => {
    if (!renderMathPreview) return;
    if (typeof window === "undefined") return;
    if (!document.getElementById("MathJax-script")) {
      (window as any).MathJax = {
        tex: { inlineMath: [["$", "$"], ["\\(", "\\)"]] },
        svg: { fontCache: "global" },
      };
      const script = document.createElement("script");
      script.id = "MathJax-script";
      script.src = "https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-svg.js";
      script.async = true;
      document.head.appendChild(script);
    }
    const timer = setTimeout(() => {
      const mj = (window as any).MathJax;
      const pane = document.getElementById("audit-diff-detail-pane");
      if (mj?.typesetPromise && pane) {
        mj.typesetPromise([pane]).catch(() => {});
      }
    }, 90);
    return () => clearTimeout(timer);
  }, [renderMathPreview, selectedItem]);

  const handleRevertItem = async (item: AuditLogItem) => {
    if (!canManage) {
      alert("⛔ 최고관리자 외에는 원복 기능을 사용할 수 없습니다.");
      return;
    }
    const isDeleteRestore = item.change_kind === "QUESTION_DELETE" && item.has_deleted_backup;
    const isCreateUndo = ["QUESTION_CREATE", "QUESTION_CLONE", "TWIN_CREATE"].includes(
      item.change_kind
    );
    const msg = isDeleteRestore
      ? `♻️ 삭제되었던 문항(${formatQuestionBadge(item.question_snapshot)})을 삭제 직전 스냅샷으로 DB에 복원하시겠습니까?`
      : isCreateUndo
        ? `⏪ 새로 생성된 문항(${formatQuestionBadge(item.question_snapshot)})을 출제 숨김 및 교재 수록 해제 처리하시겠습니까?`
        : `⏪ 이 수정 내역(${formatQuestionBadge(item.question_snapshot)})을 수정 전(Before) 값으로 되돌리시겠습니까?\n\n※ 최고관리자의 원복 작업 자체는 별도 수정 이력으로 남지 않습니다.`;

    if (!window.confirm(msg)) return;

    setIsMutating(true);
    try {
      const headers = await buildHeaders();
      const res = await fetch("/api/question-audit-logs", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ action: "revert", logId: item.log_id }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `원복 실패 (HTTP ${res.status})`);
      }
      alert("✅ 수정 전 상태로 성공적으로 복구되었습니다.");
      await fetchLogs();
    } catch (e: any) {
      alert("원복 실패: " + (e?.message || String(e)));
    } finally {
      setIsMutating(false);
    }
  };

  const handleSaveMemo = async () => {
    if (!canManage || !selectedItem) return;
    setIsMutating(true);
    try {
      const headers = await buildHeaders();
      const res = await fetch("/api/question-audit-logs", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          action: "update_memo",
          logId: selectedItem.log_id,
          adminMemo: memoDraft,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `메모 저장 실패 (HTTP ${res.status})`);
      }
      setItems((prev) =>
        prev.map((it) =>
          it.log_id === selectedItem.log_id
            ? { ...it, admin_memo: memoDraft.trim() || null }
            : it
        )
      );
      alert("✅ 최고관리자 확인 메모가 저장되었습니다.");
    } catch (e: any) {
      alert("메모 저장 실패: " + (e?.message || String(e)));
    } finally {
      setIsMutating(false);
    }
  };

  const handleDeleteLogs = async (targetIds: number[]) => {
    if (!canManage || targetIds.length === 0) return;
    if (
      !window.confirm(
        `🗑️ 선택한 수정 이력 ${targetIds.length}건을 영구 삭제하시겠습니까?\n(문항 데이터 자체는 유지되며 감사 이력 기록만 삭제됩니다.)`
      )
    ) {
      return;
    }

    setIsMutating(true);
    try {
      const headers = await buildHeaders();
      const res = await fetch("/api/question-audit-logs", {
        method: "DELETE",
        headers,
        body: JSON.stringify({ logIds: targetIds }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `삭제 실패 (HTTP ${res.status})`);
      }
      await fetchLogs();
    } catch (e: any) {
      alert("이력 삭제 실패: " + (e?.message || String(e)));
    } finally {
      setIsMutating(false);
    }
  };

  const toggleChecked = (id: number, e: React.MouseEvent) => {
    e.stopPropagation();
    setCheckedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const resetFilters = () => {
    setSearchText("");
    setKindFilter("ALL");
    setScreenFilter("ALL");
    setTenantFilter("ALL");
    setActorFilter("ALL");
    setDateFrom("");
    setDateTo("");
  };

  return (
    <div className="flex flex-col h-full bg-slate-50 p-4 lg:p-6 overflow-hidden gap-4">
      {/* 상단 헤더 & 권한 보호 배너 */}
      <div className="bg-white border border-slate-200 rounded-2xl p-4 shadow-sm shrink-0 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-100 border border-amber-200 flex items-center justify-center text-xl">
              📜
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-lg font-extrabold text-slate-900 tracking-tight">
                  LOGICA FACTORY · 문항 수정 이력
                </h1>
                {canManage ? (
                  <span className="px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-200">
                    🛡️ 최고관리자 전용 관리 모드 (원복 · 이력 삭제 가능)
                  </span>
                ) : (
                  <span className="px-2.5 py-0.5 rounded-full text-[11px] font-extrabold bg-slate-800 text-white">
                    🔒 읽기 전용 (최고관리자 외 수정·삭제 불가)
                  </span>
                )}
              </div>
              <p className="text-xs font-medium text-slate-500 mt-0.5">
                문제 교정·시험지 편집·오류 제보·DB 업로드 등 모든 경로에서 발생한 문항 변경(누가 · 언제 · 어디서 · 무엇을 · 수정 전/후)을 상세 기록합니다. 최고관리자의 작업은 기록되지 않습니다.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {canManage && checkedIds.length > 0 && (
              <button
                type="button"
                disabled={isMutating}
                onClick={() => void handleDeleteLogs(checkedIds)}
                className="px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold shadow-sm transition-colors disabled:opacity-50"
              >
                🗑️ 선택 이력 삭제 ({checkedIds.length}건)
              </button>
            )}
            <button
              type="button"
              onClick={resetFilters}
              className="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold border border-slate-200 transition-colors"
            >
              필터 초기화
            </button>
            <button
              type="button"
              disabled={isLoading}
              onClick={() => void fetchLogs()}
              className="px-4 py-2 rounded-xl bg-brand hover:bg-blue-900 text-white text-xs font-bold shadow-sm transition-colors disabled:opacity-50"
            >
              {isLoading ? "불러오는 중..." : "🔄 새로고침"}
            </button>
          </div>
        </div>

        {/* 다중 필터 바 */}
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-7 gap-2 pt-2 border-t border-slate-100">
          <div className="xl:col-span-2">
            <input
              type="text"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="🔍 교재명, 문항 번호, 발문/정답 변경어, 수정자, 문항 ID 검색..."
              className="w-full px-3 py-2 text-xs font-bold bg-slate-50 border border-slate-300 rounded-xl outline-none focus:bg-white focus:border-brand"
            />
          </div>

          {canManage && (
            <select
              value={tenantFilter}
              onChange={(e) => setTenantFilter(e.target.value)}
              className="px-2.5 py-2 text-xs font-bold bg-white border border-slate-300 rounded-xl outline-none focus:border-brand"
            >
              <option value="ALL">전체 지점/학원</option>
              {facets.tenants.map((t) => (
                <option key={t.id} value={t.id}>
                  🏢 {t.name}
                </option>
              ))}
            </select>
          )}

          <select
            value={actorFilter}
            onChange={(e) => setActorFilter(e.target.value)}
            className="px-2.5 py-2 text-xs font-bold bg-white border border-slate-300 rounded-xl outline-none focus:border-brand"
          >
            <option value="ALL">전체 수정자</option>
            {facets.actors.map((a) => (
              <option key={a} value={a}>
                👤 {a}
              </option>
            ))}
          </select>

          <select
            value={screenFilter}
            onChange={(e) => setScreenFilter(e.target.value)}
            className="px-2.5 py-2 text-xs font-bold bg-white border border-slate-300 rounded-xl outline-none focus:border-brand"
          >
            <option value="ALL">전체 수정 화면</option>
            {facets.screens.map((s) => (
              <option key={s.screen} value={s.screen}>
                📍 {s.label}
              </option>
            ))}
          </select>

          <select
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value)}
            className="px-2.5 py-2 text-xs font-bold bg-white border border-slate-300 rounded-xl outline-none focus:border-brand"
          >
            <option value="ALL">전체 작업 종류</option>
            {facets.kinds.map((k) => (
              <option key={k} value={k}>
                {CHANGE_KIND_META[k]?.label || k}
              </option>
            ))}
          </select>

          <div className="flex items-center gap-1">
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              title="시작일"
              className="w-1/2 px-2 py-2 text-[11px] font-bold bg-white border border-slate-300 rounded-xl outline-none focus:border-brand"
            />
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              title="종료일"
              className="w-1/2 px-2 py-2 text-[11px] font-bold bg-white border border-slate-300 rounded-xl outline-none focus:border-brand"
            />
          </div>
        </div>
      </div>

      {errorMsg && (
        <div className="bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold px-4 py-3 rounded-xl shrink-0">
          ⚠️ {errorMsg}
        </div>
      )}

      {/* 하단 본문: 좌측 타임라인 목록 + 우측 필드별 전·후 상세 비교 */}
      <div className="flex-1 flex gap-4 overflow-hidden min-h-0">
        {/* 좌측 리스트 */}
        <div className="w-[410px] shrink-0 bg-white border border-slate-200 rounded-2xl shadow-sm flex flex-col overflow-hidden">
          <div className="px-4 py-3 bg-slate-100/80 border-b border-slate-200 flex items-center justify-between shrink-0">
            <span className="text-xs font-extrabold text-slate-800">
              변경 타임라인 ({items.length}
              {totalMatched > items.length ? ` / 총 ${totalMatched}` : ""}건)
            </span>
            {canManage && items.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  setCheckedIds(
                    checkedIds.length === items.length ? [] : items.map((it) => it.log_id)
                  )
                }
                className="text-[11px] font-bold text-slate-500 hover:text-slate-800"
              >
                {checkedIds.length === items.length ? "전체 해제" : "전체 선택"}
              </button>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-2.5 space-y-2 custom-scroll">
            {isLoading && items.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-slate-400 text-xs font-bold gap-2 p-8">
                <div className="w-7 h-7 border-3 border-brand border-t-transparent rounded-full animate-spin" />
                <span>수정 이력을 불러오는 중입니다...</span>
              </div>
            ) : items.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center p-8 text-slate-400">
                <span className="text-3xl mb-2">📭</span>
                <p className="text-sm font-extrabold text-slate-600">기록된 문항 수정 이력이 없습니다</p>
                <p className="text-xs font-medium text-slate-400 mt-1">
                  최고관리자 외의 계정이 문항을 수정·추가·삭제하면 이곳에 상세 내역이 기록됩니다.
                </p>
              </div>
            ) : (
              items.map((item) => {
                const active = item.log_id === selectedLogId;
                const kindInfo = CHANGE_KIND_META[item.change_kind] || {
                  label: item.change_kind,
                  badgeClass: "bg-slate-100 text-slate-700 border-slate-200",
                };
                const checked = checkedIds.includes(item.log_id);

                return (
                  <div
                    key={item.log_id}
                    onClick={() => setSelectedLogId(item.log_id)}
                    className={`p-3 rounded-xl border cursor-pointer transition-all ${
                      active
                        ? "bg-blue-50/70 border-brand ring-1 ring-brand shadow-sm"
                        : "bg-white border-slate-200 hover:bg-slate-50 hover:border-slate-300"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5 mb-1.5">
                      <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                        {canManage && (
                          <input
                            type="checkbox"
                            checked={checked}
                            onClick={(e) => toggleChecked(item.log_id, e)}
                            onChange={() => {}}
                            className="w-3.5 h-3.5 accent-brand cursor-pointer"
                          />
                        )}
                        <span
                          className={`px-2 py-0.5 text-[10.5px] font-extrabold rounded-md border ${kindInfo.badgeClass}`}
                        >
                          {kindInfo.label}
                        </span>
                        <span className="px-2 py-0.5 text-[10.5px] font-bold rounded-md bg-slate-100 text-slate-600">
                          {item.source.label}
                        </span>
                        {item.reverted_at && (
                          <span className="px-2 py-0.5 text-[10px] font-extrabold rounded-md bg-emerald-100 text-emerald-800 border border-emerald-200">
                            ✓ 원복됨
                          </span>
                        )}
                      </div>
                      <span className="text-[10.5px] font-mono font-bold text-slate-400 shrink-0">
                        #{item.log_id}
                      </span>
                    </div>

                    <div className="text-xs font-extrabold text-slate-800 truncate">
                      {formatQuestionBadge(item.question_snapshot)}
                    </div>

                    <div className="mt-1 flex items-center justify-between text-[11px] text-slate-500 font-semibold">
                      <span className="truncate">
                        👤 <b className="text-slate-700">{item.actor.name}</b>
                        {item.actor.role_display ? ` (${item.actor.role_display})` : ""}
                        {item.actor.tenant_name ? ` · ${item.actor.tenant_name}` : ""}
                      </span>
                    </div>

                    <div className="mt-1 flex items-center justify-between gap-2 text-[10.5px] text-slate-400 font-medium">
                      <span>🕒 {formatKstDateTime(item.changed_at)}</span>
                      {item.diffs.length > 0 && (
                        <span className="text-brand font-bold truncate">
                          {item.diffs
                            .slice(0, 3)
                            .map((d) => d.label)
                            .join(", ")}
                          {item.diffs.length > 3 ? ` +${item.diffs.length - 3}` : ""}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* 우측 상세 전·후 비교 뷰어 */}
        <div
          id="audit-diff-detail-pane"
          className="flex-1 bg-white border border-slate-200 rounded-2xl shadow-sm flex flex-col overflow-hidden min-w-0"
        >
          {!selectedItem ? (
            <div className="h-full flex flex-col items-center justify-center text-slate-400 p-10 text-center">
              <span className="text-4xl mb-3">🔎</span>
              <p className="text-sm font-extrabold text-slate-600">
                왼쪽 목록에서 확인할 수정 이력을 선택하세요
              </p>
              <p className="text-xs font-medium text-slate-400 mt-1">
                수정자 정보, 변경 시각, 수정 경로, 항목별 수정 전·후 전문과 이미지를 비교할 수 있습니다.
              </p>
            </div>
          ) : (
            <>
              {/* 상세 상단 메타 요약 */}
              <div className="p-5 border-b border-slate-200 bg-slate-50/70 shrink-0 flex flex-col gap-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`px-2.5 py-0.5 text-xs font-extrabold rounded-lg border ${
                          CHANGE_KIND_META[selectedItem.change_kind]?.badgeClass ||
                          "bg-slate-100 text-slate-700 border-slate-200"
                        }`}
                      >
                        {CHANGE_KIND_META[selectedItem.change_kind]?.label ||
                          selectedItem.change_kind}
                      </span>
                      <span className="text-sm font-extrabold text-slate-900">
                        {selectedItem.action_label}
                      </span>
                      {selectedItem.question_snapshot?.content_locked && (
                        <span className="px-2 py-0.5 text-[11px] font-bold rounded-md bg-amber-100 text-amber-800 border border-amber-200">
                          🔒 동결(학생기록) 문항 수정됨
                        </span>
                      )}
                      {selectedItem.reverted_at && (
                        <span className="px-2.5 py-0.5 text-[11px] font-extrabold rounded-md bg-emerald-100 text-emerald-800 border border-emerald-300">
                          ✓ {formatKstDateTime(selectedItem.reverted_at)} 원복 완료 (
                          {selectedItem.reverted_by || "최고관리자"})
                        </span>
                      )}
                    </div>
                    <h2 className="text-base font-black text-slate-900 mt-1.5">
                      {formatQuestionBadge(selectedItem.question_snapshot)}
                    </h2>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={() => setRenderMathPreview((v) => !v)}
                      className={`px-3 py-1.5 rounded-xl text-xs font-bold border transition-colors ${
                        renderMathPreview
                          ? "bg-indigo-600 text-white border-indigo-600"
                          : "bg-white text-slate-700 border-slate-300 hover:bg-slate-100"
                      }`}
                    >
                      {renderMathPreview ? "∑ 수식 렌더링 ON" : "∑ 원문(LaTeX) 코드 보기"}
                    </button>

                    {canManage && selectedItem.question_id !== "*" && (
                      <button
                        type="button"
                        disabled={isMutating}
                        onClick={() => void handleRevertItem(selectedItem)}
                        className="px-3.5 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-extrabold shadow-sm transition-colors disabled:opacity-50"
                      >
                        {selectedItem.change_kind === "QUESTION_DELETE" &&
                        selectedItem.has_deleted_backup
                          ? "♻️ 삭제된 문항 DB 복원"
                          : "⏪ 수정 전 값으로 원복"}
                      </button>
                    )}

                    {canManage && (
                      <button
                        type="button"
                        disabled={isMutating}
                        onClick={() => void handleDeleteLogs([selectedItem.log_id])}
                        className="px-3 py-1.5 rounded-xl bg-white hover:bg-rose-50 text-rose-600 border border-rose-200 text-xs font-bold transition-colors disabled:opacity-50"
                      >
                        🗑️ 이력 삭제
                      </button>
                    )}
                  </div>
                </div>

                {/* 누가 / 언제 / 어디서 / 문항 식별자 4칸 요약 */}
                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2.5 text-xs">
                  <div className="bg-white border border-slate-200 rounded-xl px-3.5 py-2.5">
                    <div className="text-[10.5px] font-bold text-slate-400">누가 (수정자 · 소속)</div>
                    <div className="font-extrabold text-slate-800 mt-0.5">
                      {selectedItem.actor.name}
                      {selectedItem.actor.role_display
                        ? ` · ${selectedItem.actor.role_display}`
                        : ""}
                    </div>
                    <div className="text-[11px] font-semibold text-slate-500">
                      🏢 {selectedItem.actor.tenant_name || "소속 미지정"}
                    </div>
                  </div>

                  <div className="bg-white border border-slate-200 rounded-xl px-3.5 py-2.5">
                    <div className="text-[10.5px] font-bold text-slate-400">언제 (수정 일시)</div>
                    <div className="font-extrabold text-slate-800 mt-0.5 font-mono">
                      {formatKstDateTime(selectedItem.changed_at)}
                    </div>
                    <div className="text-[11px] font-semibold text-slate-500">
                      로그 번호 #{selectedItem.log_id}
                    </div>
                  </div>

                  <div className="bg-white border border-slate-200 rounded-xl px-3.5 py-2.5">
                    <div className="text-[10.5px] font-bold text-slate-400">어디서 (수정 경로)</div>
                    <div className="font-extrabold text-slate-800 mt-0.5">
                      {selectedItem.source.label}
                    </div>
                    <div className="text-[11px] font-mono text-slate-500">
                      {selectedItem.source.screen}
                    </div>
                  </div>

                  <div className="bg-white border border-slate-200 rounded-xl px-3.5 py-2.5">
                    <div className="text-[10.5px] font-bold text-slate-400">대상 문항 식별자</div>
                    <div className="font-mono text-[11px] font-bold text-slate-800 mt-0.5 truncate" title={selectedItem.question_id}>
                      {selectedItem.question_id}
                    </div>
                    <div className="text-[11px] font-semibold text-slate-500 truncate">
                      분류:{" "}
                      {selectedItem.question_snapshot?.taxonomy_id ||
                        selectedItem.question_snapshot?.taxonomy_name ||
                        "-"}
                    </div>
                  </div>
                </div>
              </div>

              {/* 항목별 Before vs After 비교 본문 */}
              <div className="flex-1 overflow-y-auto p-5 space-y-4 custom-scroll">
                {selectedItem.diffs.length === 0 ? (
                  <div className="p-6 rounded-xl bg-slate-50 border border-slate-200 text-xs font-semibold text-slate-600">
                    요약 메시지: {selectedItem.reason || "세부 필드 변경 정보 없음"}
                  </div>
                ) : (
                  selectedItem.diffs.map((diff) => {
                    const isImg = isImageField(diff.field);
                    const beforeImgUrl = isImg ? resolvePublicImageUrl(diff.before) : null;
                    const afterImgUrl = isImg ? resolvePublicImageUrl(diff.after) : null;

                    return (
                      <div
                        key={diff.field}
                        className="border border-slate-200 rounded-2xl overflow-hidden shadow-2xs"
                      >
                        <div className="px-4 py-2.5 bg-slate-100 border-b border-slate-200 flex items-center justify-between">
                          <span className="text-xs font-extrabold text-slate-800">
                            📌 {diff.label}
                          </span>
                          <span className="text-[11px] font-mono text-slate-400">
                            {diff.field}
                          </span>
                        </div>

                        <div className="grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
                          {/* 수정 전 (Before) */}
                          <div className="p-4 bg-rose-50/35">
                            <div className="text-[11px] font-extrabold text-rose-700 mb-2 flex items-center gap-1.5">
                              <span className="inline-block w-2 h-2 rounded-full bg-rose-500" />
                              수정 전 (Before)
                            </div>
                            {isImg ? (
                              <div className="space-y-2">
                                {beforeImgUrl ? (
                                  <div className="p-2 bg-white border border-rose-200 rounded-xl inline-block max-w-full">
                                    {/* eslint-disable-next-line @next/next/no-img-element */}
                                    <img
                                      src={beforeImgUrl}
                                      alt="수정 전 이미지"
                                      className="max-h-56 object-contain rounded"
                                    />
                                  </div>
                                ) : (
                                  <div className="text-xs font-semibold text-slate-400 italic">
                                    (이미지 없음)
                                  </div>
                                )}
                                <div className="text-[11px] font-mono text-slate-500 break-all">
                                  {formatDiffValueText(diff.before)}
                                </div>
                              </div>
                            ) : (
                              <pre className="whitespace-pre-wrap break-words font-sans text-[13px] leading-relaxed font-medium text-slate-800 bg-white/85 border border-rose-200/80 rounded-xl p-3">
                                {formatDiffValueText(diff.before)}
                              </pre>
                            )}
                          </div>

                          {/* 수정 후 (After) */}
                          <div className="p-4 bg-emerald-50/35">
                            <div className="text-[11px] font-extrabold text-emerald-800 mb-2 flex items-center gap-1.5">
                              <span className="inline-block w-2 h-2 rounded-full bg-emerald-500" />
                              수정 후 (After)
                            </div>
                            {isImg ? (
                              <div className="space-y-2">
                                {afterImgUrl ? (
                                  <div className="p-2 bg-white border border-emerald-200 rounded-xl inline-block max-w-full">
                                    {/* eslint-disable-next-line @next/next/no-img-element */}
                                    <img
                                      src={afterImgUrl}
                                      alt="수정 후 이미지"
                                      className="max-h-56 object-contain rounded"
                                    />
                                  </div>
                                ) : (
                                  <div className="text-xs font-semibold text-rose-600 italic">
                                    (이미지 삭제됨)
                                  </div>
                                )}
                                <div className="text-[11px] font-mono text-slate-500 break-all">
                                  {formatDiffValueText(diff.after)}
                                </div>
                              </div>
                            ) : (
                              <pre className="whitespace-pre-wrap break-words font-sans text-[13px] leading-relaxed font-medium text-slate-900 bg-white/90 border border-emerald-200/90 rounded-xl p-3">
                                {formatDiffValueText(diff.after)}
                              </pre>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}

                {/* 최고관리자 확인 메모 섹션 (최고관리자만 수정 가능, 타 직급은 읽기 전용 표시) */}
                {(canManage || selectedItem.admin_memo) && (
                  <div className="p-4 rounded-2xl border border-amber-200 bg-amber-50/50 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-extrabold text-amber-900">
                        📝 최고관리자 검토 메모
                      </span>
                      {!canManage && (
                        <span className="text-[11px] font-bold text-amber-700">읽기 전용</span>
                      )}
                    </div>
                    {canManage ? (
                      <div className="flex gap-2">
                        <input
                          type="text"
                          value={memoDraft}
                          onChange={(e) => setMemoDraft(e.target.value)}
                          placeholder="이 수정 내역에 대한 최고관리자 확인 메모를 남길 수 있습니다..."
                          className="flex-1 px-3 py-2 text-xs font-semibold bg-white border border-amber-300 rounded-xl outline-none focus:border-amber-600"
                        />
                        <button
                          type="button"
                          disabled={isMutating}
                          onClick={() => void handleSaveMemo()}
                          className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold shadow-sm transition-colors disabled:opacity-50"
                        >
                          메모 저장
                        </button>
                      </div>
                    ) : (
                      <p className="text-xs font-semibold text-amber-900">
                        {selectedItem.admin_memo}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
