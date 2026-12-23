// src/app/(dashboard)/taxonomy-workbench/_components/AdjacentCategoryMover.tsx
"use client";

import React, { useCallback, useMemo, useState } from "react";
import {
  WorkbenchMathBlock,
  formatLocatorLabel,
  getCleanUrl,
  resolveQuestionCurriculumMeta,
  resolveQuestionThinkingMeta,
  type NodeCountEntry,
  type ResolvedCurriculumInfo,
  type ResolvedThinkingInfo,
  type WorkbenchAxis,
  type WorkbenchCategory,
  type WorkbenchCountsBundle,
  type WorkbenchItem,
  type WorkbenchThinking,
} from "../workbenchTypes";

interface AdjacentCategoryMoverProps {
  activeAxis: WorkbenchAxis;
  activeQuestion: Record<string, any> | null;
  bookQuestions: Record<string, any>[];
  activeQuestionIndex: number;
  currMeta: ResolvedCurriculumInfo;
  thkMeta: ResolvedThinkingInfo;
  categories: WorkbenchCategory[];
  catByUpper: Map<string, WorkbenchCategory>;
  items: WorkbenchItem[];
  itemByUpper: Map<string, WorkbenchItem>;
  itemsByCatUpper: Map<string, WorkbenchItem[]>;
  thinkingList: WorkbenchThinking[];
  thkByUpper: Map<string, WorkbenchThinking>;
  counts: WorkbenchCountsBundle;
  evictSelectedIds: Set<string>;
  canEdit: boolean;
  isMutating: boolean;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  onMoveToCode: (axis: WorkbenchAxis, targetCode: string | null) => void;
  onFetchPreviewMembers: (
    axis: WorkbenchAxis,
    code: string
  ) => Promise<Record<string, any>[]>;
  onCreateNode: (payload: {
    mode: "curriculum_item" | "curriculum_category_and_item" | "thinking_leaf";
    parentCategoryId?: string;
    templateCategoryId?: string;
    leafTitle?: string;
    categoryTitle?: string;
    firstLeafTitle?: string;
    depth1?: string;
    depth2?: string;
    depth3?: string;
    assignCurrentOrSelected: boolean;
  }) => Promise<boolean>;
  onOpenRenameNode: (axis: WorkbenchAxis, code: string, currentTitle: string) => void;
  onDeleteEmptyNode: (axis: WorkbenchAxis, code: string, title: string) => void;
  onZoomImage: (url: string) => void;
}

interface CandidateLeafRow {
  code: string;
  title: string;
  subLabel: string;
  categoryId?: string;
  count: NodeCountEntry;
  isCurrent: boolean;
  canDeleteEmpty: boolean;
}

export default function AdjacentCategoryMover({
  activeAxis,
  activeQuestion,
  bookQuestions,
  activeQuestionIndex,
  currMeta,
  thkMeta,
  categories,
  catByUpper,
  items,
  itemByUpper,
  itemsByCatUpper,
  thinkingList,
  thkByUpper,
  counts,
  evictSelectedIds,
  canEdit,
  isMutating,
  searchInputRef,
  onMoveToCode,
  onFetchPreviewMembers,
  onCreateNode,
  onOpenRenameNode,
  onDeleteEmptyNode,
  onZoomImage,
}: AdjacentCategoryMoverProps) {
  const [searchKw, setSearchKw] = useState("");
  const [expandedCatIds, setExpandedCatIds] = useState<Set<string>>(new Set());
  const [expandedThkD1, setExpandedThkD1] = useState<Set<string>>(new Set());

  // 대표 문항 미리보기 상태
  const [previewCode, setPreviewCode] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewItems, setPreviewItems] = useState<Record<string, any>[]>([]);

  // 신규 분류 추가 모달 상태
  const [createModal, setCreateModal] = useState<{
    mode: "curriculum_item" | "curriculum_category_and_item" | "thinking_leaf";
    parentCategory?: WorkbenchCategory | null;
    templateCategory?: WorkbenchCategory | null;
    defaultD1?: string;
    defaultD2?: string;
  } | null>(null);
  const [formLeafTitle, setFormLeafTitle] = useState("");
  const [formCatTitle, setFormCatTitle] = useState("");
  const [formThkD1, setFormThkD1] = useState("");
  const [formThkD2, setFormThkD2] = useState("");
  const [isCustomThkD2, setIsCustomThkD2] = useState(false);
  const [assignImmediately, setAssignImmediately] = useState(true);

  const isBatchEvict = evictSelectedIds.size > 0;
  const moveButtonLabel = isBatchEvict
    ? `선택 ${evictSelectedIds.size}건 이동 →`
    : "여기로 이동 →";

  const currentCurrUpper = currMeta.effectiveLeafCode.toUpperCase();
  const currentThkUpper = thkMeta.code.toUpperCase();

  const getLeafCount = useCallback(
    (code: string): NodeCountEntry =>
      counts.byCurrLeaf[code.toUpperCase()] ||
      counts.byCurrCat[code.toUpperCase()] || { main: 0, total: 0 },
    [counts]
  );

  const getThkCount = useCallback(
    (code: string): NodeCountEntry =>
      counts.byThk[code.toUpperCase()] || { main: 0, total: 0 },
    [counts]
  );

  // 미리보기 토글
  const handleTogglePreview = async (code: string) => {
    if (previewCode === code) {
      setPreviewCode(null);
      return;
    }
    setPreviewCode(code);
    setPreviewLoading(true);
    try {
      const list = await onFetchPreviewMembers(activeAxis, code);
      setPreviewItems(list.slice(0, 4));
    } finally {
      setPreviewLoading(false);
    }
  };

  // ── 1) 교재 내 앞·뒤 문항(±8문항)이 사용 중인 맥락 추천 분류 ──
  const bookNeighborContextCurr = useMemo((): CandidateLeafRow[] => {
    if (activeQuestionIndex < 0 || bookQuestions.length <= 1) return [];
    const seen = new Set<string>();
    const out: CandidateLeafRow[] = [];
    const lo = Math.max(0, activeQuestionIndex - 8);
    const hi = Math.min(bookQuestions.length - 1, activeQuestionIndex + 8);

    for (let dist = 1; dist <= 8; dist++) {
      for (const idx of [activeQuestionIndex - dist, activeQuestionIndex + dist]) {
        if (idx < lo || idx > hi || idx === activeQuestionIndex) continue;
        const nq = bookQuestions[idx];
        const info = resolveQuestionCurriculumMeta(
          nq,
          catByUpper,
          itemByUpper,
          itemsByCatUpper
        );
        if (!info.effectiveLeafCode || info.status === "UNKNOWN") continue;
        const up = info.effectiveLeafCode.toUpperCase();
        if (up === currentCurrUpper || seen.has(up)) continue;
        seen.add(up);
        const cnt = getLeafCount(up);
        out.push({
          code: info.effectiveLeafCode,
          title: info.leafTitle,
          subLabel: `[인접 ${formatLocatorLabel(nq)}] ${info.parentTitle || info.breadcrumb}`,
          categoryId: info.categoryId,
          count: cnt,
          isCurrent: false,
          canDeleteEmpty: Boolean(info.item && cnt.total === 0),
        });
        if (out.length >= 5) return out;
      }
    }
    return out;
  }, [
    activeQuestionIndex,
    bookQuestions,
    catByUpper,
    itemByUpper,
    itemsByCatUpper,
    currentCurrUpper,
    getLeafCount,
  ]);

  const bookNeighborContextThk = useMemo((): CandidateLeafRow[] => {
    if (activeQuestionIndex < 0 || bookQuestions.length <= 1) return [];
    const seen = new Set<string>();
    const out: CandidateLeafRow[] = [];
    for (let dist = 1; dist <= 10; dist++) {
      for (const idx of [activeQuestionIndex - dist, activeQuestionIndex + dist]) {
        if (idx < 0 || idx >= bookQuestions.length || idx === activeQuestionIndex) continue;
        const info = resolveQuestionThinkingMeta(bookQuestions[idx], thkByUpper);
        if (!info.hasThinking || !info.node) continue;
        const up = info.code.toUpperCase();
        if (up === currentThkUpper || seen.has(up)) continue;
        seen.add(up);
        const cnt = getThkCount(up);
        out.push({
          code: info.node.category_id,
          title: info.node.depth3,
          subLabel: `[인접 ${formatLocatorLabel(bookQuestions[idx])}] ${info.node.depth1} > ${info.node.depth2}`,
          count: cnt,
          isCurrent: false,
          canDeleteEmpty: cnt.total === 0,
        });
        if (out.length >= 4) return out;
      }
    }
    return out;
  }, [activeQuestionIndex, bookQuestions, thkByUpper, currentThkUpper, getThkCount]);

  // ── 2) 교과: 같은 대표유형(D7 / E1·2 D5) 아래 형제 세부유형(D8 / E1·2 D6) ──
  const siblingCurrLeaves = useMemo((): CandidateLeafRow[] => {
    const cat = currMeta.category;
    if (!cat) return [];
    const sibs = itemsByCatUpper.get(cat.category_id.toUpperCase()) || [];
    return sibs.map((it) => {
      const up = it.item_id.toUpperCase();
      const cnt = getLeafCount(up);
      return {
        code: it.item_id,
        title: it.depth8 || it.depth6 || it.item_id,
        subLabel: cat.depth7 || cat.depth6 || cat.depth5,
        categoryId: cat.category_id,
        count: cnt,
        isCurrent: up === currentCurrUpper,
        canDeleteEmpty: cnt.total === 0,
      };
    });
  }, [currMeta.category, itemsByCatUpper, currentCurrUpper, getLeafCount]);

  // ── 3) 교과: 같은 소단원(D5/D6, E1·2는 D4) 내 다른 대표유형(D7/D5) 목록 ──
  const adjacentCurrCategories = useMemo(() => {
    const cat = currMeta.category;
    if (!cat) return [];
    const isE12 = currMeta.isE12Style;
    return categories.filter((c) => {
      if (c.category_id.toUpperCase() === cat.category_id.toUpperCase()) return false;
      if (c.depth1 !== cat.depth1 || c.depth2 !== cat.depth2 || c.depth3 !== cat.depth3) {
        return false;
      }
      if (isE12) return c.depth4 === cat.depth4;
      return c.depth4 === cat.depth4 && c.depth5 === cat.depth5;
    });
  }, [currMeta.category, currMeta.isE12Style, categories]);

  // ── 4) 교과: 같은 대단원(D3) 내 다른 중단원/소단원 카테고리 (더 넓은 인접 탐색용) ──
  const chapterOtherCategories = useMemo(() => {
    const cat = currMeta.category;
    if (!cat) return [];
    const adjSet = new Set(adjacentCurrCategories.map((c) => c.category_id.toUpperCase()));
    adjSet.add(cat.category_id.toUpperCase());
    return categories.filter(
      (c) =>
        !adjSet.has(c.category_id.toUpperCase()) &&
        c.depth1 === cat.depth1 &&
        c.depth2 === cat.depth2 &&
        c.depth3 === cat.depth3
    );
  }, [currMeta.category, adjacentCurrCategories, categories]);

  // ── 5) 사고력: 형제 소분류(동일 D2) 및 대분류별 트리 ──
  const thkSiblingLeaves = useMemo((): CandidateLeafRow[] => {
    const node = thkMeta.node;
    if (!node) return [];
    return thinkingList
      .filter((t) => t.depth1 === node.depth1 && t.depth2 === node.depth2)
      .map((t) => {
        const up = t.category_id.toUpperCase();
        const cnt = getThkCount(up);
        return {
          code: t.category_id,
          title: t.depth3,
          subLabel: `${t.depth1} > ${t.depth2}`,
          count: cnt,
          isCurrent: up === currentThkUpper,
          canDeleteEmpty: cnt.total === 0,
        };
      });
  }, [thkMeta.node, thinkingList, currentThkUpper, getThkCount]);

  const thkGroupedByD1 = useMemo(() => {
    const map = new Map<string, Map<string, WorkbenchThinking[]>>();
    for (const t of thinkingList) {
      let d2Map = map.get(t.depth1);
      if (!d2Map) {
        d2Map = new Map();
        map.set(t.depth1, d2Map);
      }
      const arr = d2Map.get(t.depth2);
      if (arr) arr.push(t);
      else d2Map.set(t.depth2, [t]);
    }
    return map;
  }, [thinkingList]);

  // ── 6) 전체 분류 초고속 키워드 검색 ──
  const searchResults = useMemo((): CandidateLeafRow[] => {
    const kw = searchKw.trim().toLowerCase();
    if (!kw) return [];
    const tokens = kw.split(/\s+/).filter(Boolean);

    if (activeAxis === "thinking") {
      return thinkingList
        .filter((t) => {
          const hay = `${t.category_id} ${t.depth1} ${t.depth2} ${t.depth3}`.toLowerCase();
          return tokens.every((tk) => hay.includes(tk));
        })
        .slice(0, 60)
        .map((t) => {
          const up = t.category_id.toUpperCase();
          const cnt = getThkCount(up);
          return {
            code: t.category_id,
            title: t.depth3,
            subLabel: `${t.depth1} > ${t.depth2}`,
            count: cnt,
            isCurrent: up === currentThkUpper,
            canDeleteEmpty: cnt.total === 0,
          };
        });
    }

    const out: CandidateLeafRow[] = [];
    for (const it of items) {
      const cat = catByUpper.get(it.category_id.toUpperCase());
      const leafTitle = it.depth8 || it.depth6 || it.item_id;
      const hay = `${it.item_id} ${cat?.depth2 || ""} ${cat?.depth3 || ""} ${cat?.depth4 || ""} ${cat?.depth5 || ""} ${cat?.depth6 || ""} ${cat?.depth7 || ""} ${leafTitle}`.toLowerCase();
      if (tokens.every((tk) => hay.includes(tk))) {
        const up = it.item_id.toUpperCase();
        const cnt = getLeafCount(up);
        out.push({
          code: it.item_id,
          title: leafTitle,
          subLabel: cat
            ? [cat.depth2, cat.depth3, cat.depth6 || cat.depth5, cat.depth7]
                .filter(Boolean)
                .join(" > ")
            : it.category_id,
          categoryId: it.category_id,
          count: cnt,
          isCurrent: up === currentCurrUpper,
          canDeleteEmpty: cnt.total === 0,
        });
        if (out.length >= 75) break;
      }
    }
    return out;
  }, [
    searchKw,
    activeAxis,
    thinkingList,
    items,
    catByUpper,
    currentCurrUpper,
    currentThkUpper,
    getLeafCount,
    getThkCount,
  ]);

  // 신규 분류 자동 채번 미리보기 계산
  const nextAutoCodePreview = useMemo(() => {
    if (!createModal) return "";
    if (createModal.mode === "curriculum_item" && createModal.parentCategory) {
      const cid = createModal.parentCategory.category_id;
      const pf = `${cid.toUpperCase()}-`;
      let maxSeq = 0;
      for (const it of items) {
        const up = it.item_id.toUpperCase();
        if (up.startsWith(pf)) {
          const n = parseInt(up.slice(pf.length).replace(/\D/g, ""), 10);
          if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
        }
      }
      return `${cid}-${String(maxSeq + 1).padStart(3, "0")}`;
    }
    if (
      createModal.mode === "curriculum_category_and_item" &&
      createModal.templateCategory
    ) {
      const segs = createModal.templateCategory.category_id.split("-");
      const parentPf = segs.slice(0, -1).join("-");
      const padLen = Math.max(2, (segs[segs.length - 1] || "01").length);
      let maxSeq = 0;
      const pfUp = `${parentPf.toUpperCase()}-`;
      for (const c of categories) {
        const up = c.category_id.toUpperCase();
        if (up.startsWith(pfUp)) {
          const seg = up.slice(pfUp.length).split("-")[0] || "";
          const n = parseInt(seg.replace(/\D/g, ""), 10);
          if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
        }
      }
      const nextCat = `${parentPf}-${String(maxSeq + 1).padStart(padLen, "0")}`;
      return `${nextCat} (말단: ${nextCat}-001)`;
    }
    if (createModal.mode === "thinking_leaf") {
      const sameD1 = thinkingList.filter((t) => t.depth1 === formThkD1);
      const d1Seg =
        sameD1[0]?.category_id.split("-")[1] ||
        String(thkGroupedByD1.size + 1).padStart(2, "0");
      const sameD2 = sameD1.filter((t) => t.depth2 === formThkD2.trim());
      let d2Seg = sameD2[0]?.category_id.split("-")[2] || "";
      if (!d2Seg) {
        let maxD2 = 0;
        for (const t of sameD1) {
          const n = parseInt(t.category_id.split("-")[2] || "0", 10);
          if (Number.isFinite(n) && n > maxD2) maxD2 = n;
        }
        d2Seg = String(maxD2 + 1).padStart(2, "0");
      }
      let maxD3 = 0;
      for (const t of sameD2) {
        const n = parseInt(t.category_id.split("-")[3] || "0", 10);
        if (Number.isFinite(n) && n > maxD3) maxD3 = n;
      }
      return `THK-${d1Seg}-${d2Seg}-${String(maxD3 + 1).padStart(2, "0")}`;
    }
    return "";
  }, [createModal, items, categories, thinkingList, formThkD1, formThkD2, thkGroupedByD1.size]);

  const openCreateCurrItemModal = (parentCat: WorkbenchCategory) => {
    setFormLeafTitle("");
    setAssignImmediately(true);
    setCreateModal({ mode: "curriculum_item", parentCategory: parentCat });
  };

  const openCreateCurrCatModal = (tplCat: WorkbenchCategory) => {
    setFormCatTitle("");
    setFormLeafTitle("");
    setAssignImmediately(true);
    setCreateModal({ mode: "curriculum_category_and_item", templateCategory: tplCat });
  };

  const openCreateThinkingModal = (d1?: string, d2?: string) => {
    const firstD1 = d1 || thkMeta.node?.depth1 || thinkingList[0]?.depth1 || "수와 연산 감각";
    const d2Map = thkGroupedByD1.get(firstD1);
    const firstD2 =
      d2 ||
      (thkMeta.node?.depth1 === firstD1 ? thkMeta.node?.depth2 : "") ||
      (d2Map ? Array.from(d2Map.keys())[0] : "") ||
      "";
    setFormThkD1(firstD1);
    setFormThkD2(firstD2);
    setIsCustomThkD2(false);
    setFormLeafTitle("");
    setAssignImmediately(true);
    setCreateModal({ mode: "thinking_leaf", defaultD1: firstD1, defaultD2: firstD2 });
  };

  const handleSubmitCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!createModal) return;
    if (createModal.mode === "curriculum_item" && createModal.parentCategory) {
      const ok = await onCreateNode({
        mode: "curriculum_item",
        parentCategoryId: createModal.parentCategory.category_id,
        leafTitle: formLeafTitle,
        assignCurrentOrSelected: assignImmediately,
      });
      if (ok) setCreateModal(null);
      return;
    }
    if (
      createModal.mode === "curriculum_category_and_item" &&
      createModal.templateCategory
    ) {
      const ok = await onCreateNode({
        mode: "curriculum_category_and_item",
        templateCategoryId: createModal.templateCategory.category_id,
        categoryTitle: formCatTitle,
        firstLeafTitle: formLeafTitle || formCatTitle,
        assignCurrentOrSelected: assignImmediately,
      });
      if (ok) setCreateModal(null);
      return;
    }
    if (createModal.mode === "thinking_leaf") {
      const ok = await onCreateNode({
        mode: "thinking_leaf",
        depth1: formThkD1,
        depth2: formThkD2,
        depth3: formLeafTitle,
        assignCurrentOrSelected: assignImmediately,
      });
      if (ok) setCreateModal(null);
    }
  };

  const renderCandidateRow = (row: CandidateLeafRow) => {
    const isPreviewOpen = previewCode === row.code;
    return (
      <div
        key={row.code}
        className={`rounded-xl border transition-all ${
          row.isCurrent
            ? "border-indigo-300 bg-indigo-50/50"
            : "border-slate-200 bg-white hover:border-indigo-300"
        }`}
      >
        <div className="px-3 py-2 flex items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="text-xs font-extrabold text-slate-900">
                {row.title}
              </span>
              <span className="text-[10px] font-mono font-bold text-slate-400">
                {row.code}
              </span>
              <span
                className={`px-1.5 py-0.2 rounded text-[10px] font-extrabold ${
                  row.count.total > 0
                    ? "bg-slate-100 text-slate-700"
                    : "bg-amber-50 text-amber-700 border border-amber-200"
                }`}
              >
                원본 {row.count.main} · 전체 {row.count.total}
              </span>
            </div>
            {row.subLabel && (
              <div className="text-[11px] font-medium text-slate-400 truncate mt-0.5">
                {row.subLabel}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => void handleTogglePreview(row.code)}
              className={`px-2 py-1 rounded-lg border text-[11px] font-bold cursor-pointer transition-colors ${
                isPreviewOpen
                  ? "bg-slate-800 text-white border-slate-800"
                  : "bg-slate-50 hover:bg-slate-100 text-slate-600 border-slate-200"
              }`}
              title="이 분류에 들어 있는 대표 문항을 미리 확인합니다"
            >
              👀 {isPreviewOpen ? "닫기" : "미리보기"}
            </button>

            {canEdit && (
              <button
                type="button"
                onClick={() => onOpenRenameNode(activeAxis, row.code, row.title)}
                className="px-1.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-[11px] text-slate-500 cursor-pointer"
                title="분류명 다듬기 (코드 ID는 유지됨)"
              >
                ✏️
              </button>
            )}

            {canEdit && row.canDeleteEmpty && !row.isCurrent && (
              <button
                type="button"
                onClick={() => onDeleteEmptyNode(activeAxis, row.code, row.title)}
                className="px-1.5 py-1 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-[11px] text-rose-600 cursor-pointer"
                title="소속 문항이 0개인 빈 분류 삭제"
              >
                🗑️
              </button>
            )}

            {row.isCurrent && !isBatchEvict ? (
              <span className="px-2.5 py-1 rounded-lg bg-indigo-100 text-indigo-700 text-[11px] font-black">
                현재 분류
              </span>
            ) : (
              <button
                type="button"
                disabled={!canEdit || isMutating || !activeQuestion}
                onClick={() => onMoveToCode(activeAxis, row.code)}
                className={`px-3 py-1 rounded-lg text-[11px] font-black text-white shadow-2xs transition-colors cursor-pointer disabled:opacity-40 ${
                  isBatchEvict
                    ? "bg-rose-600 hover:bg-rose-700"
                    : activeAxis === "curriculum"
                      ? "bg-indigo-600 hover:bg-indigo-700"
                      : "bg-amber-600 hover:bg-amber-700"
                }`}
              >
                {moveButtonLabel}
              </button>
            )}
          </div>
        </div>

        {/* 인라인 대표 문항 미리보기 패널 */}
        {isPreviewOpen && (
          <div className="px-3 py-2.5 border-t border-slate-100 bg-slate-50/90 rounded-b-xl">
            {previewLoading ? (
              <div className="text-[11px] font-bold text-slate-500 py-2">
                대표 문항을 불러오는 중...
              </div>
            ) : previewItems.length === 0 ? (
              <div className="text-[11px] font-bold text-slate-400 py-1">
                아직 이 분류에 소속된 문항이 없습니다.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {previewItems.map((pm) => {
                  const pImg = getCleanUrl(pm.image_url);
                  return (
                    <div
                      key={pm.question_id}
                      className="p-2 rounded-lg bg-white border border-slate-200 space-y-1"
                    >
                      <div className="text-[10px] font-extrabold text-slate-500 truncate">
                        {pm.book_name || pm.source_book_name} · {formatLocatorLabel(pm)}
                      </div>
                      {pm.question && (
                        <WorkbenchMathBlock
                          text={pm.question}
                          className="text-[11px] text-slate-800 line-clamp-3"
                        />
                      )}
                      {pImg && (
                        <img
                          src={pImg}
                          alt="미리보기"
                          onClick={() => onZoomImage(pImg)}
                          className="max-h-24 object-contain rounded cursor-zoom-in"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="flex-1 bg-white flex flex-col overflow-hidden relative">
      {/* 1. 상단 검색창 & 신규 분류 추가 버튼 바 (검색창 바로 우측에 신규 추가 버튼 밀착 배치) */}
      <div className="px-4 py-2.5 border-b border-slate-200 bg-white flex flex-wrap items-center justify-start gap-2.5 shrink-0">
        <div className="flex items-center gap-2 flex-1 min-w-[240px] max-w-2xl">
          <span className="text-xs font-black text-slate-800 shrink-0">
            {activeAxis === "curriculum"
              ? "🚀 인접 교과 분류 & 원클릭 이동"
              : "🚀 인접 사고력(THK) 분류 & 원클릭 이동"}
          </span>
          <div className="relative flex-1 max-w-md">
            <input
              ref={searchInputRef}
              type="text"
              value={searchKw}
              onChange={(e) => setSearchKw(e.target.value)}
              placeholder={
                activeAxis === "curriculum"
                  ? "전체 교과 세부유형·단원·코드 검색 (단축키 /)..."
                  : "전체 사고력(THK) 유형·영역 검색 (단축키 /)..."
              }
              className="w-full pl-3 pr-7 py-1.5 rounded-xl border border-slate-300 text-xs font-bold outline-none focus:border-indigo-500 bg-slate-50 focus:bg-white"
            />
            {searchKw && (
              <button
                type="button"
                onClick={() => setSearchKw("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 text-xs font-bold cursor-pointer"
              >
                ✕
              </button>
            )}
          </div>
        </div>

        {/* 신규 분류 추가 버튼 */}
        {canEdit && (
          <div className="flex items-center gap-1.5 shrink-0">
            {activeAxis === "curriculum" ? (
              <>
                {currMeta.category && (
                  <button
                    type="button"
                    onClick={() => openCreateCurrItemModal(currMeta.category!)}
                    className="px-2.5 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-[11px] font-extrabold transition-colors cursor-pointer"
                  >
                    + 새 세부유형({currMeta.isE12Style ? "D6" : "D8"}) 추가
                  </button>
                )}
                {currMeta.category && (
                  <button
                    type="button"
                    onClick={() => openCreateCurrCatModal(currMeta.category!)}
                    className="px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold transition-colors cursor-pointer"
                    title="같은 소단원 내에 상위 대표유형(D7)과 세부유형을 함께 신설합니다"
                  >
                    + 새 대표유형({currMeta.isE12Style ? "D5" : "D7"}) 신설
                  </button>
                )}
              </>
            ) : (
              <button
                type="button"
                onClick={() => openCreateThinkingModal()}
                className="px-3 py-1.5 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-300 text-[11px] font-extrabold transition-colors cursor-pointer"
              >
                + 새 사고력(THK) 분류 추가
              </button>
            )}
          </div>
        )}
      </div>

      {/* 2. 본문 리스트 */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-4 bg-slate-50/50 custom-scroll">
        {/* 검색 결과 모드 */}
        {searchKw.trim() ? (
          <div className="space-y-2">
            <div className="text-[11px] font-extrabold text-slate-500">
              🔍 &lsquo;{searchKw}&rsquo; 검색 결과 ({searchResults.length}건)
            </div>
            {searchResults.length === 0 ? (
              <div className="p-6 rounded-xl bg-white border border-slate-200 text-center text-xs font-bold text-slate-400">
                일치하는 분류가 없습니다. 상단 [+ 새 분류 추가] 버튼으로 바로 신설할 수 있습니다.
              </div>
            ) : (
              <div className="space-y-1.5">{searchResults.map(renderCandidateRow)}</div>
            )}
          </div>
        ) : activeAxis === "curriculum" ? (
          /* ================= 교과 분류 인접 탐색 뷰 ================= */
          <>
            {/* A. 교재 앞·뒤 문항 맥락 추천 */}
            {bookNeighborContextCurr.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-black text-indigo-700 flex items-center gap-1">
                  <span>📍 이 교재 앞·뒤 문항이 사용 중인 분류</span>
                  <span className="text-[10px] font-bold text-slate-400">
                    (단원이 통째로 잘못 잡힌 문항을 즉시 보정)
                  </span>
                </div>
                <div className="space-y-1.5">
                  {bookNeighborContextCurr.map(renderCandidateRow)}
                </div>
              </div>
            )}

            {/* B. 같은 대표유형(D7) 아래 형제 세부유형(D8) */}
            {currMeta.category && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-[11px] font-black text-slate-700">
                    🌿 같은 대표유형({currMeta.category.depth7 || currMeta.category.depth5}) 내 형제 세부유형
                  </div>
                  {canEdit && (
                    <button
                      type="button"
                      onClick={() => openCreateCurrItemModal(currMeta.category!)}
                      className="text-[11px] font-extrabold text-emerald-700 hover:underline cursor-pointer"
                    >
                      + 여기에 세부유형 추가
                    </button>
                  )}
                </div>
                {siblingCurrLeaves.length === 0 ? (
                  <div className="p-3 rounded-xl bg-white border border-slate-200 text-xs font-bold text-slate-400">
                    하위 말단 세부유형이 없습니다. [+ 여기에 세부유형 추가]로 첫 말단을 추가해 보세요.
                  </div>
                ) : (
                  <div className="space-y-1.5">{siblingCurrLeaves.map(renderCandidateRow)}</div>
                )}
              </div>
            )}

            {/* C. 같은 소단원(D5/D6) 내 인접 대표유형(D7) 아코디언 */}
            {adjacentCurrCategories.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-black text-slate-700">
                  🗂️ 같은 소단원({currMeta.category?.depth5 || currMeta.category?.depth4}) 내 인접 대표유형 ({adjacentCurrCategories.length}개)
                </div>
                <div className="space-y-1.5">
                  {adjacentCurrCategories.map((adjCat) => {
                    const cUp = adjCat.category_id.toUpperCase();
                    const open = expandedCatIds.has(cUp);
                    const subItems = itemsByCatUpper.get(cUp) || [];
                    const catCnt = counts.byCurrCat[cUp] || { main: 0, total: 0 };

                    return (
                      <div
                        key={adjCat.category_id}
                        className="rounded-xl border border-slate-200 bg-white overflow-hidden"
                      >
                        <div className="px-3 py-2 flex items-center justify-between gap-2 bg-slate-50/70">
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedCatIds((prev) => {
                                const next = new Set(prev);
                                if (next.has(cUp)) next.delete(cUp);
                                else next.add(cUp);
                                return next;
                              })
                            }
                            className="flex-1 text-left flex items-center gap-2 min-w-0 cursor-pointer"
                          >
                            <span className="text-[10px] text-slate-400">
                              {open ? "▼" : "▶"}
                            </span>
                            <span className="text-xs font-extrabold text-slate-800 truncate">
                              {adjCat.depth6 ? `[${adjCat.depth6}] ` : ""}
                              {adjCat.depth7 || adjCat.depth5}
                            </span>
                            <span className="text-[10px] font-bold text-slate-500 shrink-0">
                              (세부 {subItems.length}개 · 문항 {catCnt.total})
                            </span>
                          </button>

                          {subItems.length === 1 && canEdit && (
                            <button
                              type="button"
                              disabled={isMutating || !activeQuestion}
                              onClick={() => onMoveToCode("curriculum", subItems[0].item_id)}
                              className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-black cursor-pointer shrink-0 disabled:opacity-40"
                            >
                              바로 이동 →
                            </button>
                          )}
                        </div>

                        {open && (
                          <div className="p-2.5 space-y-1.5 border-t border-slate-100">
                            {subItems.map((it) => {
                              const iUp = it.item_id.toUpperCase();
                              const cnt = getLeafCount(iUp);
                              return renderCandidateRow({
                                code: it.item_id,
                                title: it.depth8 || it.depth6 || it.item_id,
                                subLabel: adjCat.depth7 || adjCat.depth5,
                                categoryId: adjCat.category_id,
                                count: cnt,
                                isCurrent: iUp === currentCurrUpper,
                                canDeleteEmpty: cnt.total === 0,
                              });
                            })}
                            {canEdit && (
                              <button
                                type="button"
                                onClick={() => openCreateCurrItemModal(adjCat)}
                                className="w-full py-1.5 rounded-lg border border-dashed border-emerald-300 text-emerald-700 hover:bg-emerald-50 text-[11px] font-extrabold cursor-pointer"
                              >
                                + 이 대표유형 아래 새 세부유형 추가
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* D. 같은 대단원(D3) 내 다른 소단원 둘러보기 */}
            {chapterOtherCategories.length > 0 && (
              <details className="rounded-xl border border-slate-200 bg-white p-3">
                <summary className="text-xs font-extrabold text-slate-600 cursor-pointer select-none">
                  🧭 같은 대단원({currMeta.category?.depth3}) 내 다른 소단원 전체 보기 (
                  {chapterOtherCategories.length}개 대표유형)
                </summary>
                <div className="mt-2.5 space-y-1.5">
                  {chapterOtherCategories.map((c) => {
                    const subItems = itemsByCatUpper.get(c.category_id.toUpperCase()) || [];
                    return (
                      <div
                        key={c.category_id}
                        className="p-2 rounded-lg bg-slate-50 border border-slate-200 space-y-1.5"
                      >
                        <div className="text-[11px] font-extrabold text-slate-700">
                          {c.depth4} &gt; {c.depth5} {c.depth6 ? `> ${c.depth6}` : ""} &gt;{" "}
                          <span className="text-indigo-700">{c.depth7 || c.depth5}</span>
                        </div>
                        <div className="space-y-1">
                          {subItems.map((it) => {
                            const iUp = it.item_id.toUpperCase();
                            const cnt = getLeafCount(iUp);
                            return renderCandidateRow({
                              code: it.item_id,
                              title: it.depth8 || it.depth6 || it.item_id,
                              subLabel: "",
                              categoryId: c.category_id,
                              count: cnt,
                              isCurrent: iUp === currentCurrUpper,
                              canDeleteEmpty: cnt.total === 0,
                            });
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </details>
            )}
          </>
        ) : (
          /* ================= 사고력(THK) 분류 인접 탐색 뷰 ================= */
          <>
            {/* A. 사고력 분류 해제(순수 교과 문항 처리) 원클릭 바 */}
            {thkMeta.hasThinking && canEdit && (
              <div className="p-3 rounded-xl bg-white border border-slate-200 flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-extrabold text-slate-800">
                    사고력 유형이 아닌 일반 교과 연산·개념 문제인가요?
                  </div>
                  <div className="text-[11px] text-slate-500">
                    잘못 붙은 사고력 코드를 비우고 순수 교과 분류만 유지합니다.
                  </div>
                </div>
                <button
                  type="button"
                  disabled={isMutating || !activeQuestion}
                  onClick={() => onMoveToCode("thinking", null)}
                  className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-extrabold cursor-pointer shrink-0 disabled:opacity-40"
                >
                  ✕ 사고력 분류 해제
                </button>
              </div>
            )}

            {/* B. 교재 앞·뒤 문항 맥락 사고력 분류 */}
            {bookNeighborContextThk.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-black text-amber-800">
                  📍 이 교재 앞·뒤 문항의 사고력(THK) 유형
                </div>
                <div className="space-y-1.5">
                  {bookNeighborContextThk.map(renderCandidateRow)}
                </div>
              </div>
            )}

            {/* C. 같은 중분류(THK D2) 내 형제 소분류 */}
            {thkMeta.node && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <div className="text-[11px] font-black text-slate-700">
                    🌿 같은 중분류({thkMeta.node.depth1} &gt; {thkMeta.node.depth2}) 내 형제 유형
                  </div>
                  {canEdit && (
                    <button
                      type="button"
                      onClick={() =>
                        openCreateThinkingModal(
                          thkMeta.node!.depth1,
                          thkMeta.node!.depth2
                        )
                      }
                      className="text-[11px] font-extrabold text-amber-700 hover:underline cursor-pointer"
                    >
                      + 이 중분류에 새 유형 추가
                    </button>
                  )}
                </div>
                <div className="space-y-1.5">{thkSiblingLeaves.map(renderCandidateRow)}</div>
              </div>
            )}

            {/* D. 사고력 7대 대분류 전체 트리 */}
            <div className="space-y-1.5">
              <div className="text-[11px] font-black text-slate-700">
                🧠 사고력 영역별 전체 분류표
              </div>
              {Array.from(thkGroupedByD1.entries()).map(([d1Name, d2Map]) => {
                const isSameD1 = thkMeta.node?.depth1 === d1Name;
                const isOpen = expandedThkD1.has(d1Name) || isSameD1 || !thkMeta.hasThinking;
                return (
                  <div
                    key={d1Name}
                    className="rounded-xl border border-slate-200 bg-white overflow-hidden"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedThkD1((prev) => {
                          const next = new Set(prev);
                          if (next.has(d1Name)) next.delete(d1Name);
                          else next.add(d1Name);
                          return next;
                        })
                      }
                      className="w-full px-3 py-2 bg-slate-50/80 flex items-center justify-between text-left cursor-pointer"
                    >
                      <span className="text-xs font-extrabold text-slate-800">
                        {isOpen ? "▼" : "▶"} {d1Name}
                      </span>
                      <span className="text-[10px] font-bold text-slate-400">
                        중분류 {d2Map.size}개
                      </span>
                    </button>

                    {isOpen && (
                      <div className="p-2.5 space-y-2.5 border-t border-slate-100">
                        {Array.from(d2Map.entries()).map(([d2Name, leaves]) => (
                          <div key={d2Name} className="space-y-1">
                            <div className="flex items-center justify-between px-1">
                              <span className="text-[11px] font-extrabold text-amber-900">
                                • {d2Name}
                              </span>
                              {canEdit && (
                                <button
                                  type="button"
                                  onClick={() => openCreateThinkingModal(d1Name, d2Name)}
                                  className="text-[10px] font-bold text-amber-700 hover:underline cursor-pointer"
                                >
                                  + 소분류 추가
                                </button>
                              )}
                            </div>
                            <div className="space-y-1">
                              {leaves.map((t) => {
                                const up = t.category_id.toUpperCase();
                                const cnt = getThkCount(up);
                                return renderCandidateRow({
                                  code: t.category_id,
                                  title: t.depth3,
                                  subLabel: "",
                                  count: cnt,
                                  isCurrent: up === currentThkUpper,
                                  canDeleteEmpty: cnt.total === 0,
                                });
                              })}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      {/* 3. 무결성 보장 신규 분류 추가 모달 */}
      {createModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-xs flex items-center justify-center p-4">
          <form
            onSubmit={handleSubmitCreate}
            className="bg-white w-full max-w-lg rounded-2xl border border-slate-200 shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-4 bg-slate-900 text-white flex items-center justify-between">
              <div>
                <h3 className="text-sm font-black">
                  {createModal.mode === "curriculum_item"
                    ? "➕ 새 교과 말단 세부유형 추가"
                    : createModal.mode === "curriculum_category_and_item"
                      ? "➕ 새 교과 대표유형 + 세부유형 신설"
                      : "➕ 새 사고력(THK) 분류 추가"}
                </h3>
                <p className="text-[11px] text-slate-300 mt-0.5">
                  정식 코드 자동 채번 및 DB · 온톨로지 · Storage JSON이 한 번에 동기화됩니다.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCreateModal(null)}
                className="text-slate-300 hover:text-white text-sm font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              {/* 자동 채번 코드 미리보기 */}
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between">
                <span className="font-bold text-emerald-900">자동 발급될 정식 분류 코드</span>
                <span className="font-mono font-black text-emerald-800 bg-white px-2.5 py-1 rounded-lg border border-emerald-200">
                  {nextAutoCodePreview}
                </span>
              </div>

              {createModal.mode === "curriculum_item" && createModal.parentCategory && (
                <>
                  <div className="space-y-1">
                    <label className="font-extrabold text-slate-600">상위 단원 · 대표유형</label>
                    <div className="p-2.5 rounded-lg bg-slate-100 text-slate-700 font-bold leading-snug">
                      {[
                        createModal.parentCategory.depth1,
                        createModal.parentCategory.depth2,
                        createModal.parentCategory.depth3,
                        createModal.parentCategory.depth5,
                        createModal.parentCategory.depth6,
                        createModal.parentCategory.depth7,
                      ]
                        .filter(Boolean)
                        .join(" > ")}
                    </div>
                  </div>
                  <div className="space-y-1">
                    <label className="font-extrabold text-slate-700">
                      새 말단 세부유형 이름 *
                    </label>
                    <input
                      type="text"
                      required
                      autoFocus
                      value={formLeafTitle}
                      onChange={(e) => setFormLeafTitle(e.target.value)}
                      placeholder="예: 나머지가 있는 (세 자리 수)÷(한 자리 수) 문장제"
                      className="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold outline-none focus:border-indigo-500"
                    />
                  </div>
                </>
              )}

              {createModal.mode === "curriculum_category_and_item" &&
                createModal.templateCategory && (
                  <>
                    <div className="space-y-1">
                      <label className="font-extrabold text-slate-600">소속 소단원 위치</label>
                      <div className="p-2.5 rounded-lg bg-slate-100 text-slate-700 font-bold leading-snug">
                        {[
                          createModal.templateCategory.depth1,
                          createModal.templateCategory.depth2,
                          createModal.templateCategory.depth3,
                          createModal.templateCategory.depth4,
                          createModal.templateCategory.depth5,
                          createModal.templateCategory.depth6,
                        ]
                          .filter(Boolean)
                          .join(" > ")}
                      </div>
                    </div>
                    <div className="space-y-1">
                      <label className="font-extrabold text-slate-700">
                        새 대표유형 이름 *
                      </label>
                      <input
                        type="text"
                        required
                        autoFocus
                        value={formCatTitle}
                        onChange={(e) => setFormCatTitle(e.target.value)}
                        placeholder="예: 수 카드로 나눗셈식 만들기"
                        className="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold outline-none focus:border-indigo-500"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="font-extrabold text-slate-700">
                        첫 말단 세부유형 이름 (비워두면 대표유형 이름과 동일)
                      </label>
                      <input
                        type="text"
                        value={formLeafTitle}
                        onChange={(e) => setFormLeafTitle(e.target.value)}
                        placeholder={formCatTitle || "세부유형 이름..."}
                        className="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold outline-none focus:border-indigo-500"
                      />
                    </div>
                  </>
                )}

              {createModal.mode === "thinking_leaf" && (
                <>
                  <div className="space-y-1">
                    <label className="font-extrabold text-slate-700">
                      대분류 영역 (depth1) *
                    </label>
                    <select
                      value={formThkD1}
                      onChange={(e) => {
                        const nextD1 = e.target.value;
                        setFormThkD1(nextD1);
                        const d2s = Array.from(thkGroupedByD1.get(nextD1)?.keys() || []);
                        setFormThkD2(d2s[0] || "");
                        setIsCustomThkD2(false);
                      }}
                      className="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold outline-none focus:border-amber-500"
                    >
                      {Array.from(thkGroupedByD1.keys()).map((d1) => (
                        <option key={d1} value={d1}>
                          {d1}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <label className="font-extrabold text-slate-700">
                        중분류 주제 (depth2) *
                      </label>
                      <button
                        type="button"
                        onClick={() => {
                          setIsCustomThkD2((v) => !v);
                          setFormThkD2("");
                        }}
                        className="text-[11px] font-bold text-amber-700 hover:underline cursor-pointer"
                      >
                        {isCustomThkD2 ? "기존 중분류에서 선택" : "+ 새 중분류 직접 입력"}
                      </button>
                    </div>
                    {isCustomThkD2 ? (
                      <input
                        type="text"
                        required
                        value={formThkD2}
                        onChange={(e) => setFormThkD2(e.target.value)}
                        placeholder="새 중분류 주제명 입력..."
                        className="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold outline-none focus:border-amber-500"
                      />
                    ) : (
                      <select
                        value={formThkD2}
                        onChange={(e) => setFormThkD2(e.target.value)}
                        className="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold outline-none focus:border-amber-500"
                      >
                        {Array.from(thkGroupedByD1.get(formThkD1)?.keys() || []).map(
                          (d2) => (
                            <option key={d2} value={d2}>
                              {d2}
                            </option>
                          )
                        )}
                      </select>
                    )}
                  </div>

                  <div className="space-y-1">
                    <label className="font-extrabold text-slate-700">
                      새 사고력 소분류 유형 이름 (depth3) *
                    </label>
                    <input
                      type="text"
                      required
                      autoFocus
                      value={formLeafTitle}
                      onChange={(e) => setFormLeafTitle(e.target.value)}
                      placeholder="예: 곱셈 복면산과 자리올림 추론"
                      className="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold outline-none focus:border-amber-500"
                    />
                  </div>
                </>
              )}

              {activeQuestion && (
                <label className="flex items-center gap-2 p-2.5 rounded-xl bg-slate-50 border border-slate-200 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={assignImmediately}
                    onChange={(e) => setAssignImmediately(e.target.checked)}
                    className="rounded border-slate-300 text-indigo-600"
                  />
                  <span className="font-bold text-slate-700">
                    {isBatchEvict
                      ? `생성 즉시 선택된 ${evictSelectedIds.size}개 문항을 이 분류로 이동`
                      : `생성 즉시 현재 문항(${formatLocatorLabel(activeQuestion)})을 이 분류로 이동`}
                  </span>
                </label>
              )}
            </div>

            <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setCreateModal(null)}
                className="px-4 py-2 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                취소
              </button>
              <button
                type="submit"
                disabled={isMutating}
                className="px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:bg-slate-300 text-white text-xs font-black cursor-pointer"
              >
                {isMutating ? "저장·동기화 중..." : "✓ 분류 생성 및 동기화"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
