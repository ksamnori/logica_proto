// src/components/hq/messenger/ChatRoomInviteModal.tsx
"use client";

import React, { useEffect, useMemo, useState } from "react";
import HqOrgAccordionTree from "@/components/hq/messenger/HqOrgAccordionTree";
import type { AcademyOrgChartMap } from "@/lib/academyOrgChart";
import { hqFetch } from "@/lib/hq/clientApi";
import { fetchHqMessengerDirectory } from "@/lib/hq/messengerDirectoryClient";
import type { HqMember, HqOrgChartNode } from "@/lib/hq/types";

export interface InviteMembersResult {
  mode: "ADDED_TO_GROUP" | "CREATED_GROUP";
  room_id: string;
  title: string;
  invited_ids: string[];
  invited_names: string[];
  new_message: any | null;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  roomId: string;
  roomName: string;
  isGroupRoom: boolean;
  existingMemberIds: string[];
  myInstId: string;
  myMember?: HqMember | null;
  hqMembers?: HqMember[];
  orgNodes?: HqOrgChartNode[] | null;
  branchOrgCharts?: AcademyOrgChartMap;
  allInstructors?: any[];
  viewerIsItStrategy?: boolean;
  preferredTenantName?: string;
  defaultNewGroupTitle?: string;
  onInvited: (result: InviteMembersResult) => void;
}

export default function ChatRoomInviteModal({
  isOpen,
  onClose,
  roomId,
  roomName,
  isGroupRoom,
  existingMemberIds,
  myInstId,
  myMember = null,
  hqMembers = [],
  orgNodes = null,
  branchOrgCharts,
  allInstructors = [],
  viewerIsItStrategy,
  preferredTenantName,
  defaultNewGroupTitle = "새 그룹 대화방",
  onInvited,
}: Props) {
  const [searchKeyword, setSearchKeyword] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [newGroupTitle, setNewGroupTitle] = useState(defaultNewGroupTitle);
  const [submitting, setSubmitting] = useState(false);

  const [fallbackInstructors, setFallbackInstructors] = useState<any[]>([]);
  const [fallbackHqMembers, setFallbackHqMembers] = useState<HqMember[]>([]);
  const [fallbackOrgNodes, setFallbackOrgNodes] =
    useState<HqOrgChartNode[] | null>(null);
  const [fallbackBranchCharts, setFallbackBranchCharts] = useState<
    AcademyOrgChartMap | undefined
  >(undefined);
  const [fallbackCallerIsIt, setFallbackCallerIsIt] = useState<
    boolean | undefined
  >(undefined);
  const [loadingDir, setLoadingDir] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setSearchKeyword("");
    setSelectedIds([]);
    setNewGroupTitle(defaultNewGroupTitle || "새 그룹 대화방");

    if (allInstructors.length === 0 && myInstId) {
      setLoadingDir(true);
      void (async () => {
        try {
          const res = await fetchHqMessengerDirectory({
            myInstId,
            myMember,
          });
          setFallbackInstructors(res.instructors);
          setFallbackBranchCharts(res.branchOrgCharts);
          setFallbackCallerIsIt(res.callerIsItStrategy);
        } catch {
          // ignore
        } finally {
          setLoadingDir(false);
        }
      })();
    }
  }, [isOpen, defaultNewGroupTitle, allInstructors.length, myInstId, myMember]);

  // 학원 포털 등에서 hqMembers / orgNodes 가 비어 있을 때 /api/chat/org-directory 메타 보강
  useEffect(() => {
    if (!isOpen || hqMembers.length > 0 || fallbackHqMembers.length > 0) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await hqFetch<{
          success?: boolean;
          data?: {
            hqMembers?: HqMember[];
            orgNodes?: HqOrgChartNode[] | null;
          };
        }>("/api/chat/org-directory");
        if (cancelled || !res?.data) return;
        if (Array.isArray(res.data.hqMembers)) {
          setFallbackHqMembers(res.data.hqMembers);
        }
        if (res.data.orgNodes) {
          setFallbackOrgNodes(res.data.orgNodes);
        }
      } catch {
        // ignore
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, hqMembers.length, fallbackHqMembers.length]);

  const effectiveInstructors =
    allInstructors.length > 0 ? allInstructors : fallbackInstructors;
  const effectiveHqMembers =
    hqMembers.length > 0 ? hqMembers : fallbackHqMembers;
  const effectiveOrgNodes = orgNodes || fallbackOrgNodes;
  const effectiveCallerIsIt =
    typeof viewerIsItStrategy === "boolean"
      ? viewerIsItStrategy
      : fallbackCallerIsIt;

  const disabledIds = useMemo(
    () =>
      Array.from(
        new Set([
          String(myInstId),
          ...existingMemberIds.map((x) => String(x)),
        ])
      ),
    [myInstId, existingMemberIds]
  );

  const selectedChips = useMemo(() => {
    const map = new Map<string, string>();
    effectiveInstructors.forEach((i: any) => {
      if (i?.instructor_id) {
        map.set(String(i.instructor_id), String(i.name || "구성원"));
      }
    });
    return selectedIds.map((id) => ({
      id,
      name: map.get(id) || "구성원",
    }));
  }, [effectiveInstructors, selectedIds]);

  if (!isOpen) return null;

  const toggleSelect = (id: string) => {
    if (disabledIds.includes(String(id))) return;
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const handleSubmit = async () => {
    if (selectedIds.length === 0 || submitting) return;
    setSubmitting(true);
    try {
      const res = await hqFetch<{
        success: boolean;
        data: InviteMembersResult;
      }>("/api/hq/messenger", {
        method: "POST",
        body: {
          action: "INVITE_MEMBERS",
          room_id: roomId,
          member_ids: selectedIds,
          group_title: isGroupRoom ? undefined : newGroupTitle.trim(),
        },
      });
      if (res?.data) {
        onInvited(res.data);
        onClose();
      }
    } catch (err: unknown) {
      alert(
        err instanceof Error
          ? err.message
          : "대화상대 초대 중 오류가 발생했습니다."
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[10050] bg-slate-900/55 backdrop-blur-xs flex items-end sm:items-center justify-center sm:p-4">
      <div onClick={onClose} className="fixed inset-0" />
      <div className="relative z-10 w-full sm:max-w-lg bg-white rounded-t-3xl sm:rounded-2xl border-t sm:border border-slate-200 shadow-2xl max-h-[88dvh] sm:max-h-[82vh] flex flex-col overflow-hidden">
        {/* 헤더 */}
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h3 className="text-[15px] font-extrabold text-slate-900 flex items-center gap-1.5">
              <span>👤+</span>
              <span>
                {isGroupRoom
                  ? "대화상대 초대"
                  : "대화상대 추가 (새 그룹 대화방)"}
              </span>
            </h3>
            <p className="text-xs text-slate-500 mt-0.5 truncate">
              {isGroupRoom
                ? `'${roomName}' 대화방에 새로운 구성원을 초대합니다.`
                : `현재 대화 상대와 선택한 인원으로 새 그룹 대화방을 시작합니다.`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 font-extrabold text-xs flex items-center justify-center shrink-0"
          >
            ✕
          </button>
        </div>

        {/* 1:1 방에서 초대 시 그룹방 이름 지정 안내 */}
        {!isGroupRoom && (
          <div className="px-4 py-3 bg-blue-50/60 border-b border-blue-100 space-y-2 shrink-0">
            <p className="text-[11.5px] font-semibold text-blue-800 leading-snug">
              💡 1:1 대화 내역 보호를 위해 현재 대화상대가 포함된{" "}
              <b>새 그룹 대화방</b>이 개설됩니다.
            </p>
            <div className="flex items-center gap-2">
              <span className="text-[11.5px] font-extrabold text-slate-600 shrink-0">
                그룹방 이름
              </span>
              <input
                type="text"
                value={newGroupTitle}
                onChange={(e) => setNewGroupTitle(e.target.value)}
                placeholder="새 그룹 대화방"
                maxLength={60}
                className="flex-1 rounded-xl border border-blue-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-800 outline-none focus:border-brand"
              />
            </div>
          </div>
        )}

        {/* 검색창 + 선택된 멤버 칩 */}
        <div className="p-3.5 border-b border-slate-100 space-y-2.5 bg-white shrink-0">
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">
              🔍
            </span>
            <input
              type="text"
              value={searchKeyword}
              onChange={(e) => setSearchKeyword(e.target.value)}
              placeholder="본부 부서 · 타 지점 · 구성원 이름 검색..."
              className="w-full pl-8 pr-8 py-2 rounded-xl bg-slate-100 border border-slate-200 focus:bg-white focus:border-brand text-xs font-bold text-slate-800 outline-none"
            />
            {searchKeyword && (
              <button
                type="button"
                onClick={() => setSearchKeyword("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-xs text-slate-400 hover:text-slate-700 font-bold"
              >
                ✕
              </button>
            )}
          </div>

          {selectedChips.length > 0 && (
            <div className="flex flex-wrap gap-1.5 max-h-20 overflow-y-auto custom-scroll">
              {selectedChips.map((chip) => (
                <span
                  key={chip.id}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-blue-50 border border-blue-200 text-brand text-[11.5px] font-extrabold"
                >
                  <span>{chip.name}</span>
                  <button
                    type="button"
                    onClick={() => toggleSelect(chip.id)}
                    className="text-blue-400 hover:text-rose-600 font-black ml-0.5"
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        {/* 조직도 트리 */}
        <div className="flex-1 overflow-y-auto custom-scroll p-3.5 bg-slate-50/50">
          {loadingDir && effectiveInstructors.length === 0 ? (
            <div className="py-12 text-center text-xs font-bold text-slate-400">
              조직도를 불러오는 중입니다...
            </div>
          ) : (
            <HqOrgAccordionTree
              variant="drawer"
              instructors={effectiveInstructors}
              hqMembers={effectiveHqMembers}
              orgNodes={effectiveOrgNodes}
              branchOrgCharts={
                allInstructors.length > 0
                  ? branchOrgCharts
                  : fallbackBranchCharts
              }
              myInstId={myInstId}
              myMember={myMember}
              viewerIsItStrategy={effectiveCallerIsIt}
              searchKeyword={searchKeyword}
              selectedInstIds={selectedIds}
              onToggleSelect={toggleSelect}
              preferredTenantName={preferredTenantName}
              expandAllMyTenantBranches
              disabledInstIds={disabledIds}
            />
          )}
        </div>

        {/* 하단 버튼 */}
        <div className="p-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] border-t border-slate-200 bg-white flex items-center justify-end gap-2 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2.5 rounded-xl border border-slate-200 text-slate-600 hover:bg-slate-50 text-xs font-extrabold"
          >
            취소
          </button>
          <button
            type="button"
            disabled={selectedIds.length === 0 || submitting}
            onClick={() => void handleSubmit()}
            className="px-5 py-2.5 rounded-xl bg-brand hover:bg-blue-900 text-white text-xs font-extrabold shadow-xs disabled:opacity-40 transition-colors"
          >
            {submitting
              ? "초대 중..."
              : selectedIds.length > 0
                ? isGroupRoom
                  ? `${selectedIds.length}명 초대하기`
                  : `${selectedIds.length}명 추가하여 그룹방 시작`
                : "초대할 상대 선택"}
          </button>
        </div>
      </div>
    </div>
  );
}
