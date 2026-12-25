"use client";

// 집필 원고 검수: 집필자가 올린 원고(업로드 대기실)를 기존 문제은행과 비교해 확인하고 초안 교재에 반영합니다.
// 실제 권한 검사·쓰기는 모두 서버 API(/api/manuscript-ingest/*)에서 service_role 로 수행합니다.

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { getCleanUrl } from "@/utils/examRenderUtils";
import {
  DECISIONS,
  DECISION_LABEL,
  MATCH_STATUS_LABEL,
  OWN_LINK_LABEL,
  SEPARATE_LINK_LABEL,
  describeCanonicalKey,
  differsFromMatch,
  matchCandidates,
  type Decision,
  type MatchStatus,
} from "@/lib/manuscriptIngestShared";

type Batch = Record<string, any>;
type Item = Record<string, any>;

const STATUS_LABEL: Record<string, string> = {
  PENDING_UPLOAD: "업로드 중",
  UPLOADED: "처리 대기",
  PROCESSING: "처리 중",
  REVIEW: "검수 대기",
  APPLIED: "초안",
  SUPERSEDED: "대체됨",
  FAILED: "실패",
};
const STATUS_COLOR: Record<string, string> = {
  PENDING_UPLOAD: "bg-slate-100 text-slate-600",
  UPLOADED: "bg-sky-100 text-sky-700",
  PROCESSING: "bg-indigo-100 text-indigo-700",
  REVIEW: "bg-amber-100 text-amber-800",
  APPLIED: "bg-emerald-100 text-emerald-700",
  SUPERSEDED: "bg-slate-100 text-slate-400",
  FAILED: "bg-rose-100 text-rose-700",
};
const MATCH_COLOR: Record<string, string> = {
  NEW: "bg-sky-100 text-sky-700",
  SAME_AS_EXISTING: "bg-emerald-100 text-emerald-700",
  IMAGE_UPGRADE: "bg-violet-100 text-violet-700",
  REVISION_CANDIDATE: "bg-orange-100 text-orange-700",
  CONFLICT: "bg-rose-100 text-rose-700",
};

type FilterKey = "all" | "pending" | "audit" | "changed" | "new" | "q_items" | "non_problems";

const NP_BLOCK_LABEL: Record<string, string> = {
  CONCEPT_NOTE: "개념 노트",
  SOLVING_TIP: "풀이 팁",
  LEARNING_GOAL: "학습 목표",
  CONCEPT_BUBBLE: "개념 말풍선",
  FORMULA_BOX: "공식 정리",
  REFERENCE: "참고",
};

function numericPageOf(rec: Record<string, any>): number {
  const prt = parseInt(String(rec?.final_printed_page ?? "").replace(/\D/g, ""), 10);
  if (Number.isFinite(prt) && prt > 0) return prt;
  const det = parseInt(String(rec?.detected_page_num ?? rec?.doc_page_seq ?? ""), 10);
  return Number.isFinite(det) && det > 0 ? det : 9999;
}

async function authHeaders(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  return token ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } : { "Content-Type": "application/json" };
}

async function api(path: string, init?: RequestInit) {
  const res = await fetch(path, { ...init, headers: { ...(await authHeaders()), ...(init?.headers || {}) } });
  let body: any = {};
  try {
    body = await res.json();
  } catch {
    /* ignore */
  }
  if (!res.ok && !body?.error) body.error = `서버 오류 (${res.status})`;
  return { ok: res.ok, status: res.status, body };
}

/** 검수 카드에 표시할 기존 문항: 이 초안의 문항이거나, 다른 교재에서 찾은 비교 문항 */
function referenceIdOf(it: Item, picks: Record<number, string>): string {
  return String(picks[it.staging_id] || it.matched_question_id || it.audit_flags?.compare_question_id || "");
}

/** 다른 교재의 문항인지 (합치지 않고 '같은 문제' 연결만 가능) */
function isOtherBook(it: Item, refId: string): boolean {
  return Boolean(refId) && refId !== String(it.matched_question_id || "");
}

function canLink(it: Item, refId: string): boolean {
  return Boolean(refId) && !(isOtherBook(it, refId) && differsFromMatch(it.audit_flags, refId));
}

function shortText(s: unknown, n = 260) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
}

export default function ManuscriptReviewPage() {
  const router = useRouter();
  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [statusFilter, setStatusFilter] = useState<string>("REVIEW");
  const [selectedId, setSelectedId] = useState<string>("");
  const [detail, setDetail] = useState<{ batch: Batch; items: Item[]; matched: any[]; qa_pages: any[]; target_book: any } | null>(null);
  const [books, setBooks] = useState<any[]>([]);
  const [localDecisions, setLocalDecisions] = useState<Record<number, Decision>>({});
  const [localPicks, setLocalPicks] = useState<Record<number, string>>({});
  const [filter, setFilter] = useState<FilterKey>("all");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>("");
  const [showQa, setShowQa] = useState(false);

  useEffect(() => {
    const checkAccess = async () => {
      const role = (localStorage.getItem("logica_instructor_role") || "").toUpperCase();
      const pos = localStorage.getItem("logica_instructor_position") || "";
      const isHqPath =
        typeof window !== "undefined" &&
        (window.location.pathname.startsWith("/hq") ||
          window.location.hostname.toLowerCase().startsWith("hq."));

      const isStrictSuperAdmin =
        role === "SUPER_ADMIN" ||
        pos.includes("최고관리자") ||
        pos.includes("대장");

      if (isStrictSuperAdmin) {
        setIsAuthorized(true);
        return;
      }

      alert("⛔ 집필 원고 검수는 최고관리자 전용 메뉴입니다.");
      router.replace(isHqPath ? "/hq" : "/home");
    };
    checkAccess();
  }, [router]);

  const loadBatches = useCallback(async () => {
    const qs = statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : "";
    const { ok, body } = await api(`/api/manuscript-ingest/batches${qs}`);
    if (!ok) {
      setMessage(`❌ ${body.error}`);
      return;
    }
    setBatches(body.batches || []);
  }, [statusFilter]);

  const loadDetail = useCallback(async (batchId: string) => {
    if (!batchId) return;
    setBusy(true);
    const { ok, body } = await api(`/api/manuscript-ingest/batches/${batchId}`);
    setBusy(false);
    if (!ok) {
      setMessage(`❌ ${body.error}`);
      return;
    }
    setDetail(body);
    setLocalDecisions({});
    setLocalPicks({});
    const key = body?.batch?.canonical_key;
    if (key) {
      const r = await api(`/api/manuscript-ingest/draft-books?canonical_key=${encodeURIComponent(key)}`);
      setBooks(r.ok ? r.body.books || [] : []);
    }
  }, []);

  useEffect(() => {
    if (isAuthorized) loadBatches();
  }, [isAuthorized, loadBatches]);

  useEffect(() => {
    if (selectedId) loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const matchedMap = useMemo(() => new Map((detail?.matched || []).map((q: any) => [String(q.question_id), q])), [detail]);

  // '새 문항 + 같은 문제 연결'은 CREATE_NEW 와 연결 표시로 저장되므로 화면에서는 연결 선택지로 보여 준다
  const effectiveDecision = (it: Item): Decision =>
    localDecisions[it.staging_id] ||
    (it.decision === "CREATE_NEW" && it.audit_flags?.link_same_question ? "LINK_EXISTING" : it.decision);

  const nonProblems: Item[] = useMemo(() => {
    const arr = detail?.batch?.stats?.non_problems;
    return Array.isArray(arr) ? arr : [];
  }, [detail]);

  const items = useMemo(() => {
    if (filter === "non_problems") return [];
    const all = detail?.items || [];
    return all.filter((it) => {
      const f = it.audit_flags || {};
      const qn = String(it?.payload?.question_number ?? "").trim().toUpperCase();
      if (filter === "pending") return effectiveDecision(it) === "PENDING";
      if (filter === "audit") return (f.audit_errors || []).length > 0 || (f.audit_warnings || []).length > 0;
      if (filter === "changed") return f.content_changed === true || it.match_status === "IMAGE_UPGRADE" || it.match_status === "REVISION_CANDIDATE";
      if (filter === "new") return it.match_status === "NEW";
      if (filter === "q_items") return qn === "Q";
      return true;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail, filter, localDecisions]);

  const timelineEntries = useMemo(() => {
    if (filter === "non_problems") {
      return nonProblems.map((np, idx) => ({ kind: "np" as const, np, seq: idx }));
    }
    if (filter !== "all" || nonProblems.length === 0) {
      return items.map((it, idx) => ({ kind: "prob" as const, it, seq: idx }));
    }
    const combined: Array<
      | { kind: "prob"; it: Item; page: number; sortOrder: number; seq: number }
      | { kind: "np"; np: Item; page: number; sortOrder: number; seq: number }
    > = [];
    items.forEach((it, i) => {
      const p = it.payload || {};
      combined.push({
        kind: "prob",
        it,
        page: numericPageOf(p),
        sortOrder: Number(p.sort_order) || (i + 1) * 10,
        seq: i,
      });
    });
    nonProblems.forEach((np, i) => {
      combined.push({
        kind: "np",
        np,
        page: numericPageOf(np),
        sortOrder: Number(np.sort_order) || 9000 + i,
        seq: 10000 + i,
      });
    });
    combined.sort((a, b) => a.page - b.page || a.sortOrder - b.sortOrder || a.seq - b.seq);
    return combined;
  }, [filter, items, nonProblems]);

  const counts = useMemo(() => {
    const all = detail?.items || [];
    const npIncluded = nonProblems.filter((np) => String(np?.decision || "INCLUDE").toUpperCase() !== "SKIP").length;
    const qItems = all.filter((it) => String(it?.payload?.question_number ?? "").trim().toUpperCase() === "Q");
    const qActive = qItems.filter((it) => effectiveDecision(it) !== "SKIP").length;
    const npByType: Record<string, { total: number; included: number }> = {};
    for (const np of nonProblems) {
      const bt = String(np?.block_type || "REFERENCE").toUpperCase();
      if (!npByType[bt]) npByType[bt] = { total: 0, included: 0 };
      npByType[bt].total++;
      if (String(np?.decision || "INCLUDE").toUpperCase() !== "SKIP") {
        npByType[bt].included++;
      }
    }
    return {
      total: all.length,
      pending: all.filter((it) => effectiveDecision(it) === "PENDING").length,
      dirty: Object.keys(localDecisions).length + Object.keys(localPicks).length,
      npTotal: nonProblems.length,
      npIncluded,
      npByType,
      qTotal: qItems.length,
      qActive,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail, localDecisions, localPicks, nonProblems]);

  const isReview = detail?.batch?.status === "REVIEW";
  const isAppliedDraft =
    detail?.batch?.status === "APPLIED" &&
    (!detail?.target_book || detail?.target_book?.edition_status === "DRAFT");
  const canEditBatchItems = isReview || isAppliedDraft;

  const applySuggestions = () => {
    const next: Record<number, Decision> = { ...localDecisions };
    let n = 0;
    for (const it of detail?.items || []) {
      const f = it.audit_flags || {};
      const sug = String(f.suggested_decision || "") as Decision;
      if (effectiveDecision(it) !== "PENDING") continue;
      if ((f.audit_errors || []).length > 0) continue; // 감사 오류는 직접 확인
      if (!DECISIONS.includes(sug) || sug === "PENDING") continue;
      const refId = referenceIdOf(it, localPicks);
      if (sug === "CREATE_REVISION" && !refId) continue;
      if (sug === "LINK_EXISTING" && !canLink(it, refId)) continue;
      next[it.staging_id] = sug;
      n++;
    }
    setLocalDecisions(next);
    setMessage(n ? `💡 추천 결정 ${n}건을 채웠습니다. '결정 저장'을 눌러야 반영됩니다.` : "채울 추천 결정이 없습니다. (감사 오류·후보 미선택 문항은 직접 결정하세요)");
  };

  const fillRemainingAsNew = () => {
    const next: Record<number, Decision> = { ...localDecisions };
    let n = 0;
    let linked = 0;
    for (const it of detail?.items || []) {
      const f = it.audit_flags || {};
      if (effectiveDecision(it) !== "PENDING") continue;
      if ((f.audit_errors || []).length > 0) continue; // 감사 오류 문항만 직접 확인
      // 이미 같은 문제로 확인된 문항은 연결도 남긴다 (이 초안의 기존 문항이면 그 문항에 반영)
      const same = f.suggested_decision === "LINK_EXISTING" && canLink(it, referenceIdOf(it, localPicks));
      if (same) linked++;
      next[it.staging_id] = same ? "LINK_EXISTING" : "CREATE_NEW";
      n++;
    }
    setLocalDecisions(next);
    setMessage(
      n
        ? `⚡ 남은 미결정 ${n}건을 모두 채웠습니다 (같은 문제로 연결 ${linked}건 포함). 다른 교재 문항과 합치지 않습니다. '결정 저장'을 누른 뒤 초안 교재에 반영하세요.`
        : "새 문항으로 채울 미결정 문항이 없습니다."
    );
  };

  const saveDecisions = async (): Promise<boolean> => {
    if (!detail) return false;
    const decisions = Object.entries(localDecisions).map(([sid, decision]) => ({ staging_id: Number(sid), decision }));
    const picks = Object.entries(localPicks).map(([sid, qid]) => ({ staging_id: Number(sid), matched_question_id: qid }));
    if (!decisions.length && !picks.length) return true;
    setBusy(true);
    // 후보 선택을 먼저 저장해야 '기존 문항에 연결' 결정이 통과한다
    if (picks.length) {
      const r1 = await api(`/api/manuscript-ingest/batches/${detail.batch.batch_id}`, { method: "PATCH", body: JSON.stringify({ picks }) });
      if (!r1.ok) {
        setBusy(false);
        setMessage(`❌ ${r1.body.error}`);
        return false;
      }
    }
    const r = await api(`/api/manuscript-ingest/batches/${detail.batch.batch_id}`, { method: "PATCH", body: JSON.stringify({ decisions }) });
    setBusy(false);
    if (!r.ok) {
      setMessage(`❌ ${r.body.error}`);
      return false;
    }
    const rejected = r.body.rejected || [];
    setMessage(rejected.length ? `⚠️ ${rejected.length}건 저장 안 됨: ${rejected.slice(0, 3).map((x: any) => x.reason).join(" / ")}` : "✅ 결정을 저장했습니다.");
    await loadDetail(detail.batch.batch_id);
    return rejected.length === 0;
  };

  const setTargetBook = async (bookId: string) => {
    if (!detail) return;
    setBusy(true);
    const r = await api(`/api/manuscript-ingest/batches/${detail.batch.batch_id}`, { method: "PATCH", body: JSON.stringify({ target_book_id: bookId || null }) });
    setBusy(false);
    setMessage(r.ok ? "✅ 반영할 초안 교재를 지정했습니다." : `❌ ${r.body.error}`);
    if (r.ok) loadDetail(detail.batch.batch_id);
  };

  const createDraftBook = async () => {
    if (!detail) return;
    const key = detail.batch.canonical_key;
    const title = window.prompt("초안 교재 이름", `${describeCanonicalKey(key)} 개정 초안`);
    if (title === null) return;
    setBusy(true);
    const r = await api(`/api/manuscript-ingest/draft-books`, { method: "POST", body: JSON.stringify({ canonical_key: key, title }) });
    setBusy(false);
    if (!r.ok) {
      setMessage(`❌ ${r.body.error}`);
      return;
    }
    setMessage(r.body.created ? "✅ 초안 교재를 만들었습니다." : "ℹ️ 이미 있는 초안 교재를 사용합니다.");
    await setTargetBook(String(r.body.book.book_id));
  };

  const batchAction = async (action: string, confirmMsg: string) => {
    if (!detail || !window.confirm(confirmMsg)) return;
    setBusy(true);
    const r = await api(`/api/manuscript-ingest/batches/${detail.batch.batch_id}`, { method: "PATCH", body: JSON.stringify({ action }) });
    setBusy(false);
    setMessage(r.ok ? `✅ 상태: ${STATUS_LABEL[r.body.status] || r.body.status}` : `❌ ${r.body.error}`);
    loadBatches();
    loadDetail(detail.batch.batch_id);
  };

  const toggleDropImage = async (stagingId: number, drop: boolean, slot: "all" | 1 | 2 = "all") => {
    if (!detail) return;
    setBusy(true);
    const r = await api(`/api/manuscript-ingest/batches/${detail.batch.batch_id}`, {
      method: "PATCH",
      body: JSON.stringify({ drop_images: [{ staging_id: stagingId, drop, slot }] }),
    });
    setBusy(false);
    setMessage(
      r.ok
        ? drop
          ? slot === "all"
            ? "✅ 전체 크롭 이미지를 제외했습니다(본문 텍스트만 반영됩니다)."
            : `✅ 그림 ${slot}번만 제외했습니다.`
          : slot === "all"
            ? "↩️ 크롭 이미지를 모두 복원했습니다."
            : `↩️ 그림 ${slot}번을 복원했습니다.`
        : `❌ ${r.body.error}`
    );
    if (r.ok) loadDetail(detail.batch.batch_id);
  };

  const updateNonProblem = async (
    placementKey: string,
    patch: { decision?: "INCLUDE" | "SKIP"; drop_image?: boolean }
  ) => {
    if (!detail || !placementKey) return;
    setBusy(true);
    const r = await api(`/api/manuscript-ingest/batches/${detail.batch.batch_id}`, {
      method: "PATCH",
      body: JSON.stringify({ non_problem_updates: [{ placement_key: placementKey, ...patch }] }),
    });
    setBusy(false);
    setMessage(
      r.ok
        ? patch.decision === "SKIP"
          ? "ℹ️ 해당 비문항을 OFF(제외/숨김) 처리했습니다."
          : patch.decision === "INCLUDE"
            ? "✅ 해당 비문항을 ON(표시/반영) 처리했습니다."
            : patch.drop_image
              ? "✅ 비문항 카드 이미지를 제외했습니다(텍스트만 저장됩니다)."
              : "↩️ 비문항 카드 이미지를 복원했습니다."
        : `❌ ${r.body.error}`
    );
    if (r.ok) loadDetail(detail.batch.batch_id);
  };

  const toggleNonProblemTypeBulk = async (blockType: string, enable: boolean) => {
    if (!detail) return;
    const targets = nonProblems
      .filter((np) => String(np?.block_type || "REFERENCE").toUpperCase() === blockType && np?.placement_key)
      .map((np) => ({
        placement_key: String(np.placement_key),
        decision: enable ? "INCLUDE" : "SKIP",
      }));
    if (targets.length === 0) return;
    setBusy(true);
    const r = await api(`/api/manuscript-ingest/batches/${detail.batch.batch_id}`, {
      method: "PATCH",
      body: JSON.stringify({ non_problem_updates: targets }),
    });
    setBusy(false);
    const lbl = NP_BLOCK_LABEL[blockType] || blockType;
    setMessage(
      r.ok
        ? `${enable ? "✅" : "ℹ️"} [${lbl}] 비문항 ${targets.length}건을 일괄 ${enable ? "ON(반영/표시)" : "OFF(제외/숨김)"} 처리했습니다.`
        : `❌ ${r.body.error}`
    );
    if (r.ok) loadDetail(detail.batch.batch_id);
  };

  const instantCutOrRestoreItems = async (targetItems: Item[], cut: boolean) => {
    if (!detail || targetItems.length === 0) return;
    const decisionsPayload = targetItems.map((it) => {
      if (cut) return { staging_id: Number(it.staging_id), decision: "SKIP" };
      const wasLinked = Boolean(it.matched_question_id) || it.audit_flags?.link_same_question === true;
      return {
        staging_id: Number(it.staging_id),
        decision: wasLinked ? "LINK_EXISTING" : "CREATE_NEW",
      };
    });
    setBusy(true);
    const r = await api(`/api/manuscript-ingest/batches/${detail.batch.batch_id}`, {
      method: "PATCH",
      body: JSON.stringify({ decisions: decisionsPayload }),
    });
    setBusy(false);
    setMessage(
      r.ok
        ? cut
          ? `✂️ ${targetItems.length}건의 문항을 커트(수록 제외)했습니다.`
          : `↩️ ${targetItems.length}건의 문항을 다시 포함했습니다.`
        : `❌ ${r.body.error}`
    );
    if (r.ok) loadDetail(detail.batch.batch_id);
  };

  const applyBatch = async () => {
    if (!detail) return;
    if (counts.dirty > 0) {
      const saved = await saveDecisions();
      if (!saved) return;
    }
    if (!detail.batch.target_book_id) {
      setMessage("❌ 반영할 초안 교재를 먼저 지정하세요.");
      return;
    }
    if (!window.confirm("검수 결정대로 초안 교재에 반영할까요?\n(다른 교재의 문항은 바뀌지 않습니다. 같은 문제도 새 문항으로 등록하고 연결만 남깁니다)")) return;
    setBusy(true);
    const r = await api(`/api/manuscript-ingest/batches/${detail.batch.batch_id}/apply`, { method: "POST", body: JSON.stringify({}) });
    setBusy(false);
    if (!r.ok && !r.body?.result) {
      setMessage(`❌ ${r.body.error}`);
      return;
    }
    const res = r.body.result || {};
    const failed = r.body.failed || [];
    // /taxonomy-editor 의 2시간 로컬·서버 교재 목록 캐시를 즉시 무효화하여 반영 직후 문항 수가 바로 보이게 함
    try {
      const appliedTitle =
        String(r.body?.target_book_title || "").trim() ||
        String(books.find((b) => String(b.book_id) === String(detail.batch.target_book_id))?.title || "").trim();
      localStorage.removeItem("logica_taxonomy_workbooks_v6");
      sessionStorage.removeItem("logica_taxonomy_workbooks_v6");
      if (appliedTitle) {
        const prevPending = JSON.parse(sessionStorage.getItem("logica_pending_new_workbooks") || "[]");
        const nextPending = Array.from(new Set([...(Array.isArray(prevPending) ? prevPending : []), appliedTitle]));
        sessionStorage.setItem("logica_pending_new_workbooks", JSON.stringify(nextPending));
      }
      fetch("/api/gemini-twin", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "invalidate_workbooks_cache" }),
      }).catch(() => {});
    } catch {
      /* ignore storage errors */
    }
    setMessage(
      `${failed.length ? "⚠️" : "✅"} 반영 결과: 기존 초안 문항 ${res.linked || 0} · 신규 ${res.created || 0}(같은 문제 연결 ${res.same_linked || 0}) · 개편 ${res.revisions || 0} · 내용갱신 ${res.content_updated || 0} · 그림교체 ${res.image_updated || 0} · 분류갱신 ${res.taxonomy_updated || 0} · 제외 ${res.skipped || 0} · 비문항(question_db_n) ${res.non_problems_upserted || 0} · 옛 수록 정리 ${res.stale_removed || 0}` +
        (failed.length ? ` | 실패 ${failed.length}건: ${failed.slice(0, 3).map((f: any) => `${f.placement_key} ${f.error}`).join(" / ")}` : "") +
        (r.body.warnings?.length ? ` | 주의 ${r.body.warnings.length}건: ${r.body.warnings.slice(0, 3).join(" / ")}` : "")
    );
    loadBatches();
    loadDetail(detail.batch.batch_id);
  };

  if (isAuthorized === null) return <div className="p-10 text-center font-bold text-slate-400">권한 확인 중...</div>;
  if (isAuthorized === false) return null;

  const st = detail?.batch?.stats || {};

  return (
    <div className="flex-1 h-full min-h-0 w-full overflow-y-auto custom-scroll">
      <div className="p-6 pb-24 max-w-[1600px] mx-auto">
        <div className="mb-4">
        <h1 className="text-2xl font-black text-slate-800">📥 집필 원고 검수</h1>
        <p className="text-sm text-slate-500 mt-1">
          집필자가 업로더로 올린 원고를 기존 문제은행과 비교합니다. 다른 교재(구판·MAX·PRO)에 같은 문제가 있어도 합치지 않고, 새 문항으로 등록한 뒤 &lsquo;같은 문제&rsquo;로 연결만 해 둡니다.
        </p>
      </div>

      {message && (
        <div className="mb-4 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 flex justify-between gap-4">
          <span className="break-all">{message}</span>
          <button className="text-slate-400 hover:text-slate-600" onClick={() => setMessage("")}>✕</button>
        </div>
      )}

      <div className="grid grid-cols-12 gap-4">
        {/* 배치 목록 */}
        <aside className="col-span-12 lg:col-span-3 bg-white rounded-xl border border-slate-200 p-3 h-fit lg:sticky lg:top-4">
          <div className="flex gap-2 mb-3">
            <select className="flex-1 border rounded px-2 py-1 text-sm" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="">전체 상태</option>
              {Object.entries(STATUS_LABEL).map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </select>
            <button className="px-3 py-1 text-sm rounded bg-slate-100 hover:bg-slate-200 font-bold" onClick={loadBatches}>새로고침</button>
          </div>
          {batches.length === 0 && <div className="text-sm text-slate-400 p-4 text-center">배치가 없습니다.</div>}
          <ul className="space-y-2 max-h-[70vh] overflow-y-auto">
            {batches.map((b) => (
              <li key={b.batch_id}>
                <button
                  className={`w-full text-left rounded-lg border px-3 py-2 hover:border-indigo-300 ${selectedId === b.batch_id ? "border-indigo-500 bg-indigo-50" : "border-slate-200"}`}
                  onClick={() => setSelectedId(b.batch_id)}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-black text-slate-700 truncate">{describeCanonicalKey(b.canonical_key)}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      {b.stats?.ingest_mode === "PDF_ONLY_OCR" && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded font-bold bg-purple-100 text-purple-800">PDF단독</span>
                      )}
                      <span className={`text-[10px] px-1.5 py-0.5 rounded font-bold ${STATUS_COLOR[b.status] || ""}`}>{STATUS_LABEL[b.status] || b.status}</span>
                    </div>
                  </div>
                  <div className="text-[11px] text-slate-500 truncate mt-0.5">{b.source_file_name}</div>
                  <div className="text-[10px] text-slate-400 mt-0.5">
                    {new Date(b.created_at).toLocaleString("ko-KR")} · {b.uploaded_by || ""}
                    {b.stats?.problems_total ? ` · ${b.stats.problems_total}문항` : ""}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        </aside>

        {/* 상세 */}
        <section className="col-span-12 lg:col-span-9">
          {!detail && <div className="bg-white rounded-xl border border-slate-200 p-10 text-center text-slate-400">왼쪽에서 배치를 선택하세요.</div>}
          {detail && (
            <div className="space-y-4">
              <div className="bg-white rounded-xl border border-slate-200 p-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="text-lg font-black text-slate-800">
                      {describeCanonicalKey(detail.batch.canonical_key)}{" "}
                      <span className={`ml-2 text-xs px-2 py-0.5 rounded font-bold ${STATUS_COLOR[detail.batch.status] || ""}`}>
                        {STATUS_LABEL[detail.batch.status] || detail.batch.status}
                        {st.phase === "APPLYING" ? " (반영 중)" : ""}
                      </span>
                      {st.ingest_mode === "PDF_ONLY_OCR" && (
                        <span className="ml-1.5 text-xs px-2 py-0.5 rounded font-bold bg-purple-100 text-purple-800">
                          📄 PDF 단독(OCR)
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-500 mt-1">
                      원고: {detail.batch.source_file_name} · 올린 사람: {detail.batch.uploaded_by} · 문항 {st.problems_total ?? "-"} · 비문항 {counts.npTotal} · 감사 오류 {st.audit?.errors ?? "-"} / 경고 {st.audit?.warnings ?? "-"}
                      {Number(st.ocr_patched_count) > 0 ? ` · 부분 OCR 보강 ${st.ocr_patched_count}건` : ""}
                      {st.skip_taxonomy ? " · 분류 생략됨" : ""}
                    </div>
                    {st.match_counts && (
                      <div className="flex flex-wrap gap-1 mt-2">
                        {Object.entries(st.match_counts as Record<string, number>).map(([k, v]) => (
                          <span key={k} className={`text-[11px] px-2 py-0.5 rounded font-bold ${MATCH_COLOR[k] || "bg-slate-100"}`}>
                            {MATCH_STATUS_LABEL[k as MatchStatus] || k} {v}
                          </span>
                        ))}
                      </div>
                    )}
                    {detail.batch.error && <div className="text-xs text-rose-600 mt-2 break-all">오류: {detail.batch.error}</div>}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button className="px-3 py-1.5 text-sm rounded bg-slate-100 hover:bg-slate-200 font-bold" onClick={() => loadDetail(detail.batch.batch_id)} disabled={busy}>새로고침</button>
                    <button
                      type="button"
                      className="px-3 py-1.5 text-sm rounded bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 text-indigo-700 font-bold"
                      onClick={() => {
                        const base =
                          typeof window !== "undefined" && window.location.pathname.startsWith("/hq")
                            ? "/hq/board-preview"
                            : "/board-preview";
                        const qs =
                          detail.batch.status === "APPLIED" && detail.batch.target_book_id
                            ? `book_id=${encodeURIComponent(detail.batch.target_book_id)}`
                            : `batch_id=${encodeURIComponent(detail.batch.batch_id)}`;
                        router.push(`${base}?${qs}`);
                      }}
                    >
                      🖥️ 가로칠판 미리보기
                    </button>
                    {(["FAILED", "REVIEW", "SUPERSEDED"].includes(detail.batch.status) ||
                      (detail.batch.status === "APPLIED" && detail.target_book?.edition_status !== "PUBLISHED")) && (
                      <button
                        className="px-3 py-1.5 text-sm rounded bg-sky-600 hover:bg-sky-700 text-white font-bold"
                        onClick={() =>
                          batchAction(
                            "retry",
                            detail.batch.status === "APPLIED"
                              ? "이미 초안 교재에 반영된 원고입니다.\n재업로드 없이 최신 파서·크로퍼로 다시 크롭한 뒤 검수 단계(REVIEW)로 되돌릴까요?\n(검수 후 다시 '초안 교재에 반영'을 누르면 기존 초안 문항·이미지가 중복 없이 최신본으로 덮어써집니다.)"
                              : "최신 파서·크로퍼로 이 원고를 다시 분석할까요? (재업로드 없이 워커가 즉시 재처리합니다)"
                          )
                        }
                        disabled={busy}
                      >
                        🔄 다시 처리
                      </button>
                    )}
                    {detail.batch.status === "PROCESSING" && st.phase === "APPLYING" && (
                      <button className="px-3 py-1.5 text-sm rounded bg-orange-500 text-white font-bold" onClick={() => batchAction("reset_apply", "반영 중 멈춘 배치를 검수 단계로 되돌릴까요? (이미 만든 문항은 중복 생성되지 않습니다)")} disabled={busy}>검수 단계로 되돌리기</button>
                    )}
                    {!["APPLIED", "SUPERSEDED", "PROCESSING"].includes(detail.batch.status) && (
                      <button className="px-3 py-1.5 text-sm rounded bg-white border border-rose-300 text-rose-600 font-bold" onClick={() => batchAction("discard", "이 배치를 폐기할까요? (문제은행에는 아무 변화가 없습니다)")} disabled={busy}>폐기</button>
                    )}
                  </div>
                </div>

                {isReview && (
                  <div className="mt-4 flex flex-wrap items-center gap-2 border-t pt-3">
                    <span className="text-sm font-bold text-slate-600">반영할 초안 교재</span>
                    <select
                      className="border rounded px-2 py-1 text-sm min-w-[280px]"
                      value={detail.batch.target_book_id || ""}
                      onChange={(e) => setTargetBook(e.target.value)}
                      disabled={busy}
                    >
                      <option value="">— 선택 —</option>
                      {books.filter((b) => b.edition_status === "DRAFT").map((b) => (
                        <option key={b.book_id} value={b.book_id}>{b.title} ({b.edition_code || "판본?"})</option>
                      ))}
                    </select>
                    <button className="px-3 py-1 text-sm rounded bg-slate-800 text-white font-bold" onClick={createDraftBook} disabled={busy}>+ 초안 교재 만들기</button>
                    {books.some((b) => b.edition_status === "PUBLISHED") && (
                      <span className="text-[11px] text-slate-500">출간본: {books.filter((b) => b.edition_status === "PUBLISHED").map((b) => b.title).join(", ")} (직접 수정 불가)</span>
                    )}
                  </div>
                )}
              </div>

              {/* 도구 막대 */}
              <div className="bg-white rounded-xl border border-slate-200 p-3 space-y-2.5 sticky top-0 z-10">
                <div className="flex flex-wrap items-center gap-2">
                  {([
                    ["all", `전체 ${counts.total}${counts.npTotal ? ` + 비문항 ${counts.npTotal}` : ""}`],
                    ["pending", `결정 필요 ${counts.pending}`],
                    ["audit", "감사 오류·경고"],
                    ["changed", "변경·그림교체·개편"],
                    ["new", "신규"],
                    ...(counts.qTotal > 0 ? ([["q_items", `✂️ Q 문항 ${counts.qActive}/${counts.qTotal}`]] as Array<[FilterKey, string]>) : []),
                    ...(counts.npTotal > 0 ? ([["non_problems", `📘 비문항(개념·팁) ${counts.npIncluded}/${counts.npTotal}`]] as Array<[FilterKey, string]>) : []),
                  ] as Array<[FilterKey, string]>).map(([k, label]) => (
                    <button key={k} className={`px-3 py-1 text-sm rounded-full font-bold ${filter === k ? "bg-indigo-600 text-white" : "bg-slate-100 text-slate-600"}`} onClick={() => setFilter(k)}>{label}</button>
                  ))}
                  <div className="flex-1" />
                  {detail.qa_pages?.length > 0 && (
                    <button className="px-3 py-1 text-sm rounded bg-slate-100 font-bold" onClick={() => setShowQa((v) => !v)}>{showQa ? "쪽 오버레이 닫기" : `쪽 오버레이 ${detail.qa_pages.length}`}</button>
                  )}
                  {canEditBatchItems && counts.qActive > 0 && (
                    <button
                      type="button"
                      className="px-3 py-1 text-sm rounded bg-rose-100 hover:bg-rose-600 text-rose-700 hover:text-white font-bold transition"
                      disabled={busy}
                      onClick={() => {
                        const qTargets = (detail.items || []).filter(
                          (it) =>
                            String(it?.payload?.question_number ?? "").trim().toUpperCase() === "Q" &&
                            effectiveDecision(it) !== "SKIP"
                        );
                        if (qTargets.length > 0 && window.confirm(`문항 번호 없이 'Q'로 들어간 ${qTargets.length}건을 모두 커트(반영 안 함) 처리할까요?`)) {
                          void instantCutOrRestoreItems(qTargets, true);
                        }
                      }}
                    >
                      ✂️ Q 문항 일괄 커트 ({counts.qActive})
                    </button>
                  )}
                  {isReview && (
                    <>
                      <button className="px-3 py-1 text-sm rounded bg-amber-100 text-amber-800 font-bold" onClick={applySuggestions} disabled={busy}>추천대로 채우기</button>
                      {counts.pending > 0 && (
                        <button
                          className="px-3 py-1 text-sm rounded bg-sky-100 text-sky-800 font-bold"
                          onClick={fillRemainingAsNew}
                          disabled={busy}
                          title="감사 오류가 없는 나머지 미결정 문항을 한 번에 새 문항으로 등록합니다. 같은 문제로 추천된 문항은 연결도 함께 남깁니다."
                        >
                          모두 새 문항으로
                        </button>
                      )}
                      <button className="px-3 py-1 text-sm rounded bg-indigo-600 text-white font-bold disabled:opacity-50" onClick={saveDecisions} disabled={busy || counts.dirty === 0}>결정 저장{counts.dirty ? ` (${counts.dirty})` : ""}</button>
                      <button className="px-3 py-1 text-sm rounded bg-emerald-600 text-white font-bold disabled:opacity-50" onClick={applyBatch} disabled={busy || counts.pending > 0 || !detail.batch.target_book_id}>초안 교재에 반영</button>
                    </>
                  )}
                  {isAppliedDraft && counts.dirty > 0 && (
                    <button className="px-3 py-1 text-sm rounded bg-indigo-600 text-white font-bold disabled:opacity-50" onClick={saveDecisions} disabled={busy}>
                      변경사항 초안 즉시 반영 ({counts.dirty})
                    </button>
                  )}
                </div>

                {/* 비문항 유형별 일괄 ON/OFF 토글 스위치 */}
                {counts.npTotal > 0 && canEditBatchItems && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-100">
                    <span className="text-xs font-black text-sky-800 mr-1">📘 비문항 유형별 ON/OFF:</span>
                    {Object.entries(counts.npByType).map(([bt, info]) => {
                      const allOn = info.included === info.total && info.total > 0;
                      const someOn = info.included > 0 && info.included < info.total;
                      const lbl = NP_BLOCK_LABEL[bt] || bt;
                      return (
                        <button
                          key={bt}
                          type="button"
                          disabled={busy}
                          onClick={() => void toggleNonProblemTypeBulk(bt, !allOn)}
                          className={`px-2.5 py-0.5 rounded-full text-xs font-bold border transition ${
                            allOn
                              ? "bg-sky-600 border-sky-600 text-white"
                              : someOn
                                ? "bg-sky-50 border-sky-300 text-sky-800"
                                : "bg-slate-100 border-slate-200 text-slate-500 hover:bg-slate-200"
                          }`}
                          title={`클릭 시 [${lbl}] 비문항 ${info.total}건을 일괄 ${allOn ? "OFF(제외)" : "ON(반영)"} 처리합니다.`}
                        >
                          {allOn ? "●" : someOn ? "◐" : "○"} {lbl} ({info.included}/{info.total})
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {showQa && (
                <div className="bg-white rounded-xl border border-slate-200 p-3 grid grid-cols-2 md:grid-cols-4 gap-3">
                  {detail.qa_pages.map((p: any) => (
                    <a key={p.name} href={p.url} target="_blank" rel="noreferrer" className="block border rounded overflow-hidden hover:ring-2 ring-indigo-300">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={p.url} alt={p.name} className="w-full" loading="lazy" />
                      <div className="text-[11px] text-center py-1 text-slate-500">{p.name}</div>
                    </a>
                  ))}
                </div>
              )}

              {/* 문항 & 비문항(question_db_n) 목록 */}
              <div className="space-y-3">
                {timelineEntries.map((entry) => {
                  if (entry.kind === "np") {
                    const np = entry.np;
                    const pk = String(np.placement_key || "");
                    const btype = String(np.block_type || "REFERENCE").toUpperCase();
                    const npDec = String(np.decision || "INCLUDE").toUpperCase() === "SKIP" ? "SKIP" : "INCLUDE";
                    const cardImg = np.card_image_url || np.image_url || null;
                    const typeLabel = NP_BLOCK_LABEL[btype] || btype;
                    return (
                      <div
                        key={`np-${pk || entry.seq}`}
                        className={`rounded-xl border p-3 ${npDec === "SKIP" ? "bg-slate-50 border-slate-200 opacity-65" : "bg-sky-50/40 border-sky-200"}`}
                      >
                        <div className="flex flex-wrap items-center gap-2 mb-2">
                          <span className="text-xs font-black text-slate-700">
                            p.{np.final_printed_page ?? np.detected_page_num ?? "?"} · {np.corner_name || np.sub_unit || ""}
                          </span>
                          <span className="text-[11px] px-2 py-0.5 rounded font-bold bg-sky-100 text-sky-800">
                            📘 비문항 · {typeLabel}
                          </span>
                          {np.title && np.title !== typeLabel && (
                            <span className="text-xs font-bold text-slate-600">{np.title}</span>
                          )}
                          <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-white border border-sky-200 text-sky-700 font-semibold">
                            question_db_n 적재
                          </span>
                          <div className="flex-1" />
                          {canEditBatchItems && np._orig_card_image && !cardImg && (
                            <button
                              type="button"
                              className="text-[11px] px-2 py-0.5 rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-100 font-bold"
                              onClick={() => updateNonProblem(pk, { drop_image: false })}
                              disabled={busy || !pk}
                            >
                              ↩️ 카드 이미지 복원
                            </button>
                          )}
                          <select
                            className="border border-sky-300 bg-white rounded px-2 py-1 text-xs font-bold text-slate-700"
                            value={npDec}
                            disabled={!canEditBatchItems || busy || !pk}
                            onChange={(e) => updateNonProblem(pk, { decision: e.target.value === "SKIP" ? "SKIP" : "INCLUDE" })}
                          >
                            <option value="INCLUDE">ON · question_db_n 반영/표시</option>
                            <option value="SKIP">OFF · 비문항 제외/숨김</option>
                          </select>
                        </div>
                        <div className="rounded-lg bg-white/90 border border-sky-100 p-2.5">
                          <div className="text-[13px] text-slate-700 whitespace-pre-wrap">{shortText(np.content, 520)}</div>
                          {cardImg && (
                            <div className="mt-2 relative inline-block">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img src={getCleanUrl(String(cardImg))} alt={typeLabel} className="max-h-48 border rounded bg-white" loading="lazy" />
                              {isReview && pk && (
                                <button
                                  type="button"
                                  onClick={() => updateNonProblem(pk, { drop_image: true })}
                                  disabled={busy}
                                  className="absolute top-1 right-1 px-1.5 py-0.5 rounded bg-slate-900/75 hover:bg-rose-600 text-white text-[10px] font-bold"
                                >
                                  ✕ 카드 이미지 제외
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  }

                  const it = entry.it;
                  const p = it.payload || {};
                  const f = it.audit_flags || {};
                  const pickedId = referenceIdOf(it, localPicks);
                  const otherBook = isOtherBook(it, pickedId);
                  const mq = pickedId ? matchedMap.get(String(pickedId)) : null;
                  const dec = effectiveDecision(it);
                  const cands: any[] = matchCandidates(f);
                  const needsPick = it.match_status === "CONFLICT" || (it.match_status === "NEW" && cands.length > 0);
                  return (
                    <div key={it.staging_id} className={`bg-white rounded-xl border p-3 ${dec === "PENDING" ? "border-amber-300" : "border-slate-200"}`}>
                      <div className="flex flex-wrap items-center gap-2 mb-2">
                        <span className="text-xs font-black text-slate-700">p.{p.final_printed_page ?? "?"} · {p.corner_name || p.sub_unit || ""} · {p.question_number}{Number(p.sub_num) ? `(${p.sub_num})` : ""}</span>
                        <span className={`text-[11px] px-2 py-0.5 rounded font-bold ${MATCH_COLOR[it.match_status] || ""}`}>{MATCH_STATUS_LABEL[it.match_status as MatchStatus] || it.match_status}</span>
                        {f.content_changed && <span className="text-[11px] px-2 py-0.5 rounded font-bold bg-orange-50 text-orange-700">변경: {(f.changes || []).join("·")}</span>}
                        {mq?.content_locked && <span className="text-[11px] px-2 py-0.5 rounded font-bold bg-slate-800 text-white">🔒 학생 기록 있음</span>}
                        {p.ocr_patched && (
                          <span
                            className="text-[11px] px-2 py-0.5 rounded font-bold bg-sky-100 text-sky-800"
                            title={p.ocr_patch_kind === "FIGURE_CAPTION" ? "그림 캡션([그림 정보])이 부분 OCR로 추가되었습니다." : "윤곽선 텍스트 또는 특수 폰트 영역이 부분 패치 OCR로 복구되었습니다."}
                          >
                            🩹 OCR 자동보강
                          </span>
                        )}
                        {Array.isArray(p.ocr_needed_reasons) &&
                          p.ocr_needed_reasons.some((r: string) => r === "OUTLINED_OR_EMPTY_TEXT" || r === "BROKEN_PUA_GLYPH") && (
                            <span className="text-[11px] px-2 py-0.5 rounded font-bold bg-rose-100 text-rose-800" title={`사유: ${p.ocr_needed_reasons.join(", ")}`}>
                              🔎 OCR 확인 필요
                            </span>
                          )}
                        {(f.audit_errors || []).map((e: any, i: number) => (
                          <span key={`e${i}`} className="text-[11px] px-2 py-0.5 rounded font-bold bg-rose-100 text-rose-700" title={e.detail}>오류 {e.code}</span>
                        ))}
                        {(f.audit_warnings || []).map((e: any, i: number) => (
                          <span key={`w${i}`} className="text-[11px] px-2 py-0.5 rounded font-bold bg-yellow-100 text-yellow-800" title={e.detail}>경고 {e.code}</span>
                        ))}
                        <div className="flex-1" />
                        {canEditBatchItems && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void instantCutOrRestoreItems([it], dec !== "SKIP")}
                            className={`px-2.5 py-1 rounded text-xs font-bold border transition ${
                              dec === "SKIP"
                                ? "bg-emerald-50 hover:bg-emerald-600 text-emerald-700 hover:text-white border-emerald-300"
                                : String(p.question_number || "").toUpperCase() === "Q"
                                  ? "bg-rose-600 hover:bg-rose-700 text-white border-rose-600"
                                  : "bg-white hover:bg-rose-50 text-slate-600 hover:text-rose-700 border-slate-300"
                            }`}
                            title={dec === "SKIP" ? "커트(제외)를 취소하고 다시 교재에 포함합니다." : "이 문항을 즉시 커트(반영 안 함) 처리합니다."}
                          >
                            {dec === "SKIP" ? "↩️ 제외 해제" : String(p.question_number || "").toUpperCase() === "Q" ? "✂️ Q 커트" : "✂️ 커트"}
                          </button>
                        )}
                        <select
                          className={`border rounded px-2 py-1 text-sm font-bold ${dec === "PENDING" ? "border-amber-400 bg-amber-50" : ""}`}
                          value={dec}
                          disabled={!canEditBatchItems || busy}
                          onChange={(e) => setLocalDecisions((prev) => ({ ...prev, [it.staging_id]: e.target.value as Decision }))}
                        >
                          {DECISIONS.map((d) => (
                            <option key={d} value={d} disabled={(d === "CREATE_REVISION" && !pickedId) || (d === "LINK_EXISTING" && !canLink(it, pickedId))}>
                              {d === "LINK_EXISTING" ? (otherBook ? SEPARATE_LINK_LABEL : pickedId ? OWN_LINK_LABEL : DECISION_LABEL[d]) : DECISION_LABEL[d]}{f.suggested_decision === d && d !== "PENDING" ? " (추천)" : ""}
                            </option>
                          ))}
                        </select>
                      </div>
                      {f.reason && <div className="text-[12px] text-slate-500 mb-2">{f.reason}</div>}

                      <div className="grid md:grid-cols-2 gap-3">
                        <div className="rounded-lg bg-slate-50 p-2">
                          <div className="flex items-center justify-between mb-1 gap-2 flex-wrap">
                            <span className="text-[11px] font-black text-indigo-600">새 원고 (학생·전자칠판·프린트 노출)</span>
                            <div className="flex items-center gap-1 flex-wrap">
                              {isReview && Array.isArray(p._dropped_slots) && p._dropped_slots.map((sNum: number) => (
                                <button
                                  key={`restore-${sNum}`}
                                  type="button"
                                  className="text-[11px] px-2 py-0.5 rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-100 font-bold"
                                  onClick={() => toggleDropImage(it.staging_id, false, sNum === 2 ? 2 : 1)}
                                  disabled={busy}
                                >
                                  ↩️ 그림{sNum} 복원
                                </button>
                              ))}
                              {isReview && (p.image_url || p.image_2_url) && (
                                <button
                                  type="button"
                                  className="text-[11px] px-2 py-0.5 rounded border border-rose-200 bg-white text-rose-600 hover:bg-rose-50 font-bold"
                                  onClick={() => toggleDropImage(it.staging_id, true, "all")}
                                  disabled={busy}
                                  title="본문 텍스트/수식과 똑같은 그림이 중복 크롭되었을 때 전체 이미지를 빼고 본문 텍스트만 남깁니다."
                                >
                                  🖼️ 전체 이미지 제외
                                </button>
                              )}
                              {isReview && !p.image_url && !p.image_2_url && p._dropped_images && !Array.isArray(p._dropped_slots) && (
                                <button
                                  type="button"
                                  className="text-[11px] px-2 py-0.5 rounded border border-slate-300 bg-white text-slate-600 hover:bg-slate-100 font-bold"
                                  onClick={() => toggleDropImage(it.staging_id, false, "all")}
                                  disabled={busy}
                                >
                                  ↩️ 이미지 되살리기
                                </button>
                              )}
                            </div>
                          </div>
                          <div className="text-[13px] text-slate-700 whitespace-pre-wrap">{shortText(p.question, 400)}</div>
                          {p.answer && <div className="text-[12px] text-slate-500 mt-1">정답: {shortText(p.answer, 80)}</div>}
                          {p._dropped_images && !p.image_url && (
                            <div className="text-[11px] text-slate-400 mt-1">이미지가 제외되어 본문 LaTeX 수식만 반영됩니다.</div>
                          )}
                          <div className="flex gap-2 mt-2 flex-wrap">
                            {(
                              p._orig_images
                                ? ([1, 2] as const)
                                    .filter((sNum) => Boolean(p._orig_images?.[`slot${sNum}`]?.url) && !(p._dropped_slots || []).includes(sNum))
                                    .map((sNum) => ({ slot: sNum, url: String(p._orig_images[`slot${sNum}`].url) }))
                                : ([
                                    p.image_url ? { slot: 1 as const, url: String(p.image_url) } : null,
                                    p.image_2_url ? { slot: 2 as const, url: String(p.image_2_url) } : null,
                                  ].filter(Boolean) as Array<{ slot: 1 | 2; url: string }>)
                            ).map(({ slot: sNum, url: u }) => (
                              <div key={`${sNum}-${u}`} className="relative group inline-block">
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img src={getCleanUrl(u)} alt="" className="max-h-40 border rounded bg-white" loading="lazy" />
                                {isReview && (
                                  <button
                                    type="button"
                                    onClick={() => toggleDropImage(it.staging_id, true, sNum)}
                                    disabled={busy}
                                    title={`그림 ${sNum}번만 제외합니다 (다른 그림은 유지)`}
                                    className="absolute top-1 right-1 px-1.5 py-0.5 rounded bg-slate-900/75 hover:bg-rose-600 text-white text-[10px] font-bold shadow-xs"
                                  >
                                    ✕ 그림{sNum} 제외
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                          {p.visual_desc && (
                            <div className="mt-2 rounded border border-indigo-100 bg-indigo-50/60 px-2.5 py-1.5 text-[11.5px] text-slate-600">
                              <span className="font-extrabold text-indigo-700 mr-1.5">🤖 AI·검색 참고용 그림 텍스트 (학생 화면 비노출):</span>
                              <span className="whitespace-pre-wrap">{shortText(p.visual_desc, 340)}</span>
                            </div>
                          )}
                        </div>
                        <div className="rounded-lg bg-slate-50 p-2">
                          <div className="text-[11px] font-black text-emerald-700 mb-1">{otherBook ? "다른 교재의 문항 (합치지 않음)" : "기존 문항"} {mq ? `· ${mq.book_name || ""}` : ""}</div>
                          {mq ? (
                            <>
                              <div className="text-[13px] text-slate-700 whitespace-pre-wrap">{shortText(mq.question, 400)}</div>
                              {mq.answer && <div className="text-[12px] text-slate-500 mt-1">정답: {shortText(mq.answer, 80)}</div>}
                              <div className="flex gap-2 mt-2 flex-wrap">
                                {[mq.image_url, mq.image_2_url].filter(Boolean).map((u: string) => (
                                  // eslint-disable-next-line @next/next/no-img-element
                                  <img key={u} src={getCleanUrl(u)} alt="" className="max-h-40 border rounded bg-white" loading="lazy" />
                                ))}
                              </div>
                            </>
                          ) : (
                            <div className="text-[12px] text-slate-400">연결된 기존 문항 없음</div>
                          )}
                          {needsPick && isReview && cands.length > 0 && (
                            <div className="mt-2">
                              <div className="text-[11px] font-bold text-slate-500 mb-1">후보에서 고르기</div>
                              <div className="flex flex-wrap gap-1">
                                {cands.slice(0, 6).map((c: any) => (
                                  <button
                                    key={c.question_id}
                                    className={`text-[11px] px-2 py-0.5 rounded border ${String(pickedId) === String(c.question_id) ? "border-emerald-500 bg-emerald-50 font-bold" : "border-slate-300 bg-white"}`}
                                    onClick={() => setLocalPicks((prev) => ({ ...prev, [it.staging_id]: String(c.question_id) }))}
                                    title={(c.changes || []).length ? `다른 점: ${(c.changes || []).join(", ")}` : "비교 가능한 내용 동일"}
                                  >
                                    {c.locked ? "🔒 " : ""}{c.book_name || String(c.question_id).slice(0, 8)}
                                    {(c.changes || []).length ? ` (다름: ${(c.changes || []).join("·")})` : " (동일)"}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
                {timelineEntries.length === 0 && (
                  <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-slate-400">
                    {filter === "non_problems" ? "추출된 비문항이 없습니다." : "해당하는 문항이 없습니다."}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      </div>
      </div>
    </div>
  );
}
