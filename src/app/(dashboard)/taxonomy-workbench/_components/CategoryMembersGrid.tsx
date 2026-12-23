// src/app/(dashboard)/taxonomy-workbench/_components/CategoryMembersGrid.tsx
"use client";

import React, { useMemo, useState } from "react";
import {
  WorkbenchMathBlock,
  difficultyBadgeClass,
  extractHoldMeta,
  formatLocatorLabel,
  getCleanUrl,
  type ResolvedCurriculumInfo,
  type ResolvedThinkingInfo,
  type WorkbenchAxis,
} from "../workbenchTypes";

interface CategoryMembersGridProps {
  activeAxis: WorkbenchAxis;
  currMeta: ResolvedCurriculumInfo;
  thkMeta: ResolvedThinkingInfo;
  activeQuestion: Record<string, any> | null;
  activeBookGradeCode: string | null;
  members: Record<string, any>[];
  isLoadingMembers: boolean;
  includeChildrenForCat: boolean;
  onToggleIncludeChildrenForCat: (next: boolean) => void;
  evictSelectedIds: Set<string>;
  onToggleEvictSelect: (qid: string) => void;
  onClearEvictSelection: () => void;
  heldQuestionIdSet: Set<string>;
  isMutating: boolean;
  onToggleHoldMembers: (
    questionIds: string[],
    nextHeld: boolean,
    clearEvict?: boolean
  ) => void;
  canEdit: boolean;
  onZoomImage: (url: string) => void;
  onRefreshMembers: () => void;
}

function isGradeNear(baseGradeCode: string | null, candGradeCode: string | null): boolean {
  if (!baseGradeCode || !candGradeCode) return true;
  const toNum = (g: string): number | null => {
    const m = g.toUpperCase().match(/^([EMH])([1-6])$/);
    if (!m) return null;
    if (m[1] === "E") return Number(m[2]);
    if (m[1] === "M") return 6 + Number(m[2]);
    return 9 + Number(m[2]);
  };
  const b = toNum(baseGradeCode);
  const c = toNum(candGradeCode);
  if (b === null || c === null) return true;
  // 초등(1~6) / 중등(7~9) / 고등(10~12) 학교급 경계 및 ±1학년 이내 우선 필터
  if (b <= 6 && c >= 7) return false;
  if (b >= 7 && b <= 9 && (c <= 5 || c >= 10)) return false;
  if (b >= 10 && c <= 8) return false;
  return Math.abs(b - c) <= 2;
}

export default function CategoryMembersGrid({
  activeAxis,
  currMeta,
  thkMeta,
  activeQuestion,
  activeBookGradeCode,
  members,
  isLoadingMembers,
  includeChildrenForCat,
  onToggleIncludeChildrenForCat,
  evictSelectedIds,
  onToggleEvictSelect,
  onClearEvictSelection,
  heldQuestionIdSet,
  isMutating,
  onToggleHoldMembers,
  canEdit,
  onZoomImage,
  onRefreshMembers,
}: CategoryMembersGridProps) {
  // 기본값: 기존 학원 주교재·워크북은 서버에서 이미 배제되므로, 출판 교재 + 추가·파생 풀 전체를 즉시 표시
  const [onlyMainOrWorkbook, setOnlyMainOrWorkbook] = useState(false);
  const [sameSchoolBandOnly, setSameSchoolBandOnly] = useState(true);
  const [gridCols, setGridCols] = useState<2 | 3>(2);
  const [showAnswers, setShowAnswers] = useState(true);

  const activeQid = String(activeQuestion?.question_id || "").trim();

  const activeCode =
    activeAxis === "curriculum"
      ? currMeta.effectiveLeafCode
      : thkMeta.hasThinking
        ? thkMeta.code
        : "";

  const activeTitle =
    activeAxis === "curriculum"
      ? currMeta.leafTitle
      : thkMeta.hasThinking
        ? thkMeta.leafTitle
        : "사고력 분류 미지정";

  const countsSummary = useMemo(() => {
    let mainCnt = 0;
    for (const m of members) {
      if (m._sourceKind === "MAIN" || m._sourceKind === "WORKBOOK") mainCnt += 1;
    }
    return {
      mainCnt,
      otherCnt: Math.max(0, members.length - mainCnt),
      total: members.length,
    };
  }, [members]);

  const filteredMembers = useMemo(() => {
    const list = members.filter((m) => {
      const qid = String(m.question_id || "").trim();
      // 현재 보고 있는 기준 문항은 항상 맨 앞에 노출
      if (qid && qid === activeQid) return true;

      if (onlyMainOrWorkbook) {
        if (m._sourceKind !== "MAIN" && m._sourceKind !== "WORKBOOK") {
          return false;
        }
      }
      if (activeAxis === "thinking" && sameSchoolBandOnly && activeBookGradeCode) {
        if (!isGradeNear(activeBookGradeCode, m._gradeCode || null)) {
          return false;
        }
      }
      return true;
    });

    // 현재 기준 문항이 목록에 있으면 맨 앞으로 고정해 나란히 대조하기 쉽게 정렬
    return [...list].sort((a, b) => {
      const aIsCur = String(a.question_id || "").trim() === activeQid ? 0 : 1;
      const bIsCur = String(b.question_id || "").trim() === activeQid ? 0 : 1;
      return aIsCur - bIsCur;
    });
  }, [
    members,
    activeQid,
    onlyMainOrWorkbook,
    activeAxis,
    sameSchoolBandOnly,
    activeBookGradeCode,
  ]);

  return (
    <div className="h-[52%] min-h-[250px] border-b border-slate-200 bg-white flex flex-col overflow-hidden">
      {/* 상단 바 — 우상단 글로벌 플로팅 알림바 영역을 피해 좌측 정렬 + 우측 안전 여백 확보 */}
      <div className="pl-4 pr-72 py-2 border-b border-slate-100 bg-slate-50/80 flex flex-col gap-1.5 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`px-2 py-0.5 rounded-md text-[11px] font-black shrink-0 ${
              activeAxis === "curriculum"
                ? "bg-indigo-600 text-white"
                : "bg-amber-500 text-white"
            }`}
          >
            {activeAxis === "curriculum" ? "📚 현재 교과 분류 소속" : "🧠 현재 사고력 분류 소속"}
          </span>
          <h3 className="text-xs font-extrabold text-slate-900 truncate" title={activeTitle}>
            {activeTitle}
          </h3>
          {activeCode && (
            <span className="text-[11px] font-mono font-bold text-slate-400 shrink-0">
              ({activeCode})
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-start gap-1.5">
          {activeAxis === "curriculum" && currMeta.status === "CATEGORY_ONLY" && (
            <label className="flex items-center gap-1 px-2 py-1 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-[11px] font-bold cursor-pointer select-none">
              <input
                type="checkbox"
                checked={includeChildrenForCat}
                onChange={(e) => onToggleIncludeChildrenForCat(e.target.checked)}
                className="rounded border-amber-300 text-amber-600"
              />
              <span>하위 D8 문항 포함</span>
            </label>
          )}

          {/* 전체(출판교재+추가·파생) vs 출판 교재 원본만 토글 */}
          <div className="flex items-center bg-slate-200/70 p-0.5 rounded-lg text-[11px] font-bold">
            <button
              type="button"
              onClick={() => setOnlyMainOrWorkbook(false)}
              className={`px-2 py-0.5 rounded-md transition-all cursor-pointer ${
                !onlyMainOrWorkbook
                  ? "bg-white text-indigo-700 shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              전체 ({countsSummary.total})
            </button>
            <button
              type="button"
              onClick={() => setOnlyMainOrWorkbook(true)}
              className={`px-2 py-0.5 rounded-md transition-all cursor-pointer ${
                onlyMainOrWorkbook
                  ? "bg-white text-slate-900 shadow-2xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              출판 교재만 ({countsSummary.mainCnt})
            </button>
          </div>

          {activeAxis === "thinking" && activeBookGradeCode && (
            <button
              type="button"
              onClick={() => setSameSchoolBandOnly((v) => !v)}
              className={`px-2 py-1 rounded-lg border text-[11px] font-bold cursor-pointer transition-colors ${
                sameSchoolBandOnly
                  ? "bg-amber-50 border-amber-300 text-amber-900"
                  : "bg-white border-slate-200 text-slate-500"
              }`}
              title="사고력 분류는 전 학년 공통 코드이므로 동일 학교급·인접 학년 문항만 추려 봅니다"
            >
              🎯 인접 학년만
            </button>
          )}

          <button
            type="button"
            onClick={() => setShowAnswers((s) => !s)}
            className={`px-2 py-1 rounded-lg border text-[11px] font-bold cursor-pointer ${
              showAnswers
                ? "bg-emerald-50 border-emerald-200 text-emerald-800"
                : "bg-white border-slate-200 text-slate-500"
            }`}
          >
            정답 {showAnswers ? "ON" : "OFF"}
          </button>

          <button
            type="button"
            onClick={() => setGridCols((c) => (c === 2 ? 3 : 2))}
            className="px-2 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-bold text-slate-600 cursor-pointer"
          >
            {gridCols}열 보기
          </button>

          <button
            type="button"
            onClick={onRefreshMembers}
            className="px-2 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-bold text-slate-600 cursor-pointer"
            title="소속 문항 새로고침"
          >
            🔄 새로고침
          </button>
        </div>
      </div>

      {/* 역방향 솎아내기(다중 선택 일괄 이관 / 재분류 후보 일괄 담기) 안내 배너 */}
      {evictSelectedIds.size > 0 && (
        <div className="px-4 py-2 bg-rose-50 border-b border-rose-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="text-xs font-extrabold text-rose-800 flex items-center gap-1.5">
            <span>🧹 역방향 솎아내기 모드:</span>
            <span>
              결이 다른 문항 <strong>{evictSelectedIds.size}개</strong> 선택됨 — 아래 인접 분류로
              바로 내보내거나 <strong>재분류 후보(보류함)</strong>에 담아둘 수 있습니다.
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={!canEdit || isMutating}
              onClick={() =>
                onToggleHoldMembers(Array.from(evictSelectedIds), true, true)
              }
              className="px-2.5 py-1 rounded-md bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-white text-[11px] font-extrabold cursor-pointer shadow-2xs"
              title="선택한 문항들을 모두 재분류 후보(보류함)에 담아두고 선택을 해제합니다"
            >
              📌 선택 {evictSelectedIds.size}개 재분류 후보 담기
            </button>
            <button
              type="button"
              onClick={onClearEvictSelection}
              className="px-2.5 py-1 rounded-md bg-white border border-rose-300 text-rose-700 text-[11px] font-extrabold hover:bg-rose-100 cursor-pointer"
            >
              선택 해제 ✕
            </button>
          </div>
        </div>
      )}

      {/* 소속 문항 그리드 본문 */}
      <div className="flex-1 overflow-y-auto p-3.5 bg-slate-50/40 custom-scroll">
        {!activeQuestion ? (
          <div className="h-full flex items-center justify-center text-xs font-bold text-slate-400">
            문항을 선택하면 같은 분류에 속한 문제들이 여기에 표시됩니다.
          </div>
        ) : !activeCode ? (
          <div className="h-full flex flex-col items-center justify-center text-center gap-1.5 p-6">
            <span className="text-2xl">
              {activeAxis === "thinking" ? "📘" : "⚠️"}
            </span>
            <p className="text-xs font-extrabold text-slate-700">
              {activeAxis === "thinking"
                ? "이 문항은 현재 지정된 사고력(THK) 분류가 없습니다 (순수 교과 문항)."
                : "이 문항은 아직 교과 분류 코드가 없습니다."}
            </p>
            <p className="text-[11px] text-slate-500">
              {activeAxis === "thinking"
                ? "사고력 요소가 있는 문제라면 아래 패널에서 알맞은 사고력 유형을 클릭해 즉시 배정하세요."
                : "아래 인접·교재 맥락 분류 또는 검색을 통해 알맞은 말단 분류로 바로 보내세요."}
            </p>
          </div>
        ) : isLoadingMembers ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-slate-500">
            <div className="w-6 h-6 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
            <span className="text-xs font-bold">
              [{activeCode}] 분류에 속한 문항들을 불러오는 중입니다...
            </span>
          </div>
        ) : filteredMembers.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center gap-2 p-6">
            <p className="text-xs font-bold text-slate-500">
              현재 필터 조건({onlyMainOrWorkbook ? "출판 교재 원본만" : "전체 · 학원 주교재/워크북 제외"})에 해당하는 소속 문항이 없습니다.
            </p>
            {onlyMainOrWorkbook && countsSummary.otherCnt > 0 && (
              <button
                type="button"
                onClick={() => setOnlyMainOrWorkbook(false)}
                className="px-3 py-1.5 rounded-lg bg-indigo-50 text-indigo-700 border border-indigo-200 text-xs font-extrabold hover:bg-indigo-100 cursor-pointer"
              >
                파생·추가 문항 {countsSummary.otherCnt}개 포함해서 보기
              </button>
            )}
          </div>
        ) : (
          <div
            className={`grid gap-3 ${
              gridCols === 3
                ? "grid-cols-1 md:grid-cols-2 xl:grid-cols-3"
                : "grid-cols-1 lg:grid-cols-2"
            }`}
          >
            {filteredMembers.map((m) => {
              const qid = String(m.question_id || "").trim();
              const isCurrent = qid === activeQid;
              const isEvictChecked = evictSelectedIds.has(qid);
              const isHeld =
                heldQuestionIdSet.has(qid) ||
                extractHoldMeta(m.raw_source_tags).held;
              const imgUrl = getCleanUrl(m.image_url);
              const bookTitle = String(
                m.book_name || m.source_book_name || "출처 미상"
              ).trim();

              return (
                <div
                  key={qid}
                  className={`rounded-xl border p-3 bg-white flex flex-col justify-between gap-2 transition-all ${
                    isCurrent
                      ? "border-2 border-indigo-600 ring-2 ring-indigo-100 shadow-sm"
                      : isEvictChecked
                        ? "border-2 border-rose-500 bg-rose-50/30"
                        : isHeld
                          ? "border-2 border-amber-400 bg-amber-50/25 shadow-2xs"
                          : "border-slate-200 hover:border-slate-300 shadow-2xs"
                  }`}
                >
                  <div className="space-y-2">
                    {/* 카드 상단 출처 & 재분류 후보 담기 / 솎아내기 체크박스 */}
                    <div className="flex items-start justify-between gap-1.5 pb-1.5 border-b border-slate-100">
                      <div className="flex flex-wrap items-center gap-1 min-w-0">
                        {isCurrent && (
                          <span className="px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[10px] font-black shrink-0">
                            ★ 현재 문항
                          </span>
                        )}
                        {isHeld && isCurrent && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-500 text-white text-[10px] font-black shrink-0">
                            📌 보류중
                          </span>
                        )}
                        <span
                          className="text-[11px] font-extrabold text-slate-800 truncate max-w-[170px]"
                          title={bookTitle}
                        >
                          {bookTitle}
                        </span>
                        <span className="text-[11px] font-bold text-slate-500 shrink-0">
                          {formatLocatorLabel(m)}
                        </span>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {m._sourceKind === "DERIVED" && (
                          <span className="px-1.5 py-0.2 rounded bg-violet-50 text-violet-700 border border-violet-200 text-[10px] font-bold">
                            파생
                          </span>
                        )}
                        {m.difficulty && m.difficulty !== "미지정" && (
                          <span
                            className={`px-1.5 py-0.2 rounded border text-[10px] font-bold ${difficultyBadgeClass(
                              m.difficulty
                            )}`}
                          >
                            {m.difficulty}
                          </span>
                        )}
                        {canEdit && !isCurrent && (
                          <>
                            <button
                              type="button"
                              disabled={isMutating}
                              onClick={() => onToggleHoldMembers([qid], !isHeld, false)}
                              className={`px-1.5 py-0.5 rounded border text-[10px] font-extrabold transition-colors cursor-pointer disabled:opacity-50 ${
                                isHeld
                                  ? "bg-amber-500 hover:bg-amber-600 text-white border-amber-600"
                                  : "bg-amber-50 hover:bg-amber-100 text-amber-900 border-amber-300"
                              }`}
                              title={
                                isHeld
                                  ? "재분류 후보(보류함)에 담겨 있는 문항입니다 (클릭 시 보류 해제)"
                                  : "이 문제를 바로 재분류 후보(보류함)에 담아둡니다"
                              }
                            >
                              {isHeld ? "📌 보류중 ✕" : "📌 후보담기"}
                            </button>
                            <label
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-rose-50 cursor-pointer select-none"
                              title="이 문항이 현재 분류와 어울리지 않으면 체크하여 지금 바로 다른 분류로 내보냅니다"
                            >
                              <input
                                type="checkbox"
                                checked={isEvictChecked}
                                onChange={() => onToggleEvictSelect(qid)}
                                className="rounded border-slate-300 text-rose-600 cursor-pointer"
                              />
                              <span className="text-[10px] font-bold text-slate-400 hover:text-rose-600">
                                솎아내기
                              </span>
                            </label>
                          </>
                        )}
                      </div>
                    </div>

                    {/* 발문 */}
                    {m.question && (
                      <WorkbenchMathBlock
                        text={m.question}
                        className="text-xs font-medium text-slate-800 leading-relaxed line-clamp-4 whitespace-pre-wrap"
                      />
                    )}

                    {/* 썸네일 이미지 */}
                    {imgUrl && (
                      <div className="bg-slate-50 rounded-lg border border-slate-100 p-1.5 flex justify-center">
                        <img
                          src={imgUrl}
                          alt="문항 도형"
                          onClick={() => onZoomImage(imgUrl)}
                          className="max-h-36 object-contain rounded cursor-zoom-in"
                        />
                      </div>
                    )}

                    {m.question_2 && (
                      <WorkbenchMathBlock
                        text={m.question_2}
                        className="text-xs font-medium text-slate-700 leading-relaxed line-clamp-2 whitespace-pre-wrap"
                      />
                    )}
                  </div>

                  {/* 하단 정답 & 반대 축 보조 배지 */}
                  <div className="pt-1.5 border-t border-slate-100 flex items-center justify-between gap-2 text-[11px]">
                    {showAnswers ? (
                      <div className="font-bold text-emerald-800 truncate max-w-[65%]">
                        <span className="text-slate-400 mr-1">답:</span>
                        <WorkbenchMathBlock
                          text={m.answer}
                          className="inline"
                          placeholder="-"
                        />
                      </div>
                    ) : (
                      <span />
                    )}

                    <span className="text-[10px] font-bold text-slate-400 truncate">
                      {activeAxis === "curriculum"
                        ? m.thk_taxonomy_id
                          ? `🧠 ${m.thk_taxonomy_name || m.thk_taxonomy_id}`
                          : ""
                        : m.taxonomy_name
                          ? `📚 ${m.taxonomy_name}`
                          : ""}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
