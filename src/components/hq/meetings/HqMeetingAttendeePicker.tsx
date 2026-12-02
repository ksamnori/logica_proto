// src/components/hq/meetings/HqMeetingAttendeePicker.tsx
"use client";

import React, { useEffect, useMemo, useState } from "react";
import { hqFetch } from "@/lib/hq/clientApi";
import {
  getRankLevel,
  getRankMeta,
  HQ_ALL_RANK_LIST,
  HQ_RANK_LIST,
} from "@/lib/hq/constants";
import type { DirectoryInstructorRow } from "@/lib/hq/messengerDirectoryClient";
import { isHqTenantName } from "@/lib/hq/messengerOrgFilter";
import {
  buildFlatOrgTreeOptions,
  normalizeOrgNodes,
} from "@/lib/hq/orgTreeHelper";
import type {
  HqMeetingAttendee,
  HqMeetingRsvpStatus,
  HqMember,
  HqOrgChartNode,
  HqRankCode,
} from "@/lib/hq/types";

interface Props {
  members: HqMember[];
  orgNodes?: HqOrgChartNode[] | null;
  attendees: HqMeetingAttendee[];
  onChange: (next: HqMeetingAttendee[]) => void;
  showRsvpStatus?: boolean;
  readOnly?: boolean;
}

const RSVP_BADGE: Record<
  HqMeetingRsvpStatus | "PENDING",
  { label: string; cls: string }
> = {
  ATTENDING: {
    label: "참석",
    cls: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  MAYBE: {
    label: "미정",
    cls: "bg-amber-50 text-amber-700 border-amber-200",
  },
  DECLINED: {
    label: "불참",
    cls: "bg-rose-50 text-rose-700 border-rose-200",
  },
  PENDING: {
    label: "미응답",
    cls: "bg-slate-100 text-slate-500 border-slate-200",
  },
};

const ACADEMY_POS_ORDER: Record<string, number> = {
  대표원장: 1,
  원장: 1,
  부원장: 2,
  실장: 3,
  팀장: 4,
  전임강사: 5,
  파트강사: 6,
  조교: 7,
};

interface BranchStaffItem {
  instructor_id: string;
  name: string;
  branchName: string;
  positionLabel: string;
  deptLabel: string;
}

function matchesMember(att: HqMeetingAttendee, m: HqMember): boolean {
  if (att.member_id && att.member_id === m.instructor_id) return true;
  return !att.member_id && att.name === m.name;
}

function matchesBranchMember(
  att: HqMeetingAttendee,
  b: BranchStaffItem
): boolean {
  return Boolean(att.member_id && String(att.member_id) === b.instructor_id);
}

export default function HqMeetingAttendeePicker({
  members,
  orgNodes,
  attendees,
  onChange,
  showRsvpStatus = false,
  readOnly = false,
}: Props) {
  const [expandedOrgIds, setExpandedOrgIds] = useState<Set<string>>(
    () => new Set()
  );
  // 기본으로 닫혀 있는 타 지점 아코디언 상태
  const [otherBranchesOpen, setOtherBranchesOpen] = useState(false);
  const [expandedBranchNames, setExpandedBranchNames] = useState<Set<string>>(
    () => new Set()
  );
  const [branchStaffRaw, setBranchStaffRaw] = useState<BranchStaffItem[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [includeSubOrgs, setIncludeSubOrgs] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");

  const activeMembers = useMemo(
    () => members.filter((m) => m.work_status === "재직" && !m.is_ghost),
    [members]
  );

  // 타 지점(가맹점·직영학원) 재직 구성원 목록 로드
  useEffect(() => {
    if (readOnly) return;
    let cancelled = false;
    setLoadingBranches(true);
    void (async () => {
      try {
        const res = await hqFetch<{
          success?: boolean;
          data?: {
            instructors?: DirectoryInstructorRow[];
            callerIsItStrategy?: boolean;
          };
        }>("/api/chat/org-directory");
        if (cancelled || !res?.data?.instructors) return;

        const hqIdSet = new Set(
          members.map((m) => String(m.instructor_id))
        );
        const callerIsIt = Boolean(res.data.callerIsItStrategy);
        const list: BranchStaffItem[] = [];

        res.data.instructors.forEach((inst) => {
          const id = String(inst.instructor_id || "").trim();
          if (!id || hqIdSet.has(id)) return;
          const bName = String(inst.academy_tenant?.name || "").trim();
          if (inst.is_hq_tenant || isHqTenantName(bName)) return;
          if (inst.is_dev_super_admin && !callerIsIt) return;

          const pos = String(inst.chat_position || inst.position || "선생님").trim();
          const dept = String(inst.department || "").trim();
          list.push({
            instructor_id: id,
            name: String(inst.name || "구성원").trim(),
            branchName: bName || "타 지점",
            positionLabel: pos,
            deptLabel: dept,
          });
        });

        setBranchStaffRaw(list);
      } catch {
        // ignore
      } finally {
        if (!cancelled) setLoadingBranches(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [readOnly, members]);

  // 선택된 구성원 빠른 조회 맵 (본부 + 타 지점 통합)
  const attendeeByMemberId = useMemo(() => {
    const map = new Map<string, HqMeetingAttendee>();
    activeMembers.forEach((m) => {
      const hit = attendees.find((a) => matchesMember(a, m));
      if (hit) map.set(m.instructor_id, hit);
    });
    branchStaffRaw.forEach((b) => {
      if (map.has(b.instructor_id)) return;
      const hit = attendees.find((a) => matchesBranchMember(a, b));
      if (hit) map.set(b.instructor_id, hit);
    });
    return map;
  }, [activeMembers, branchStaffRaw, attendees]);

  // activeMembers 및 branchStaffRaw에 매칭되지 않는 외부/퇴직 기존 참석자 보존용
  const unmatchedAttendees = useMemo(
    () =>
      attendees.filter(
        (a) =>
          !activeMembers.some((m) => matchesMember(a, m)) &&
          !branchStaffRaw.some((b) => matchesBranchMember(a, b))
      ),
    [activeMembers, branchStaffRaw, attendees]
  );

  const applySelectedMemberIds = (nextIdSet: Set<string>) => {
    if (readOnly) return;
    const nextList: HqMeetingAttendee[] = [];
    activeMembers.forEach((m) => {
      if (!nextIdSet.has(m.instructor_id)) return;
      const existing = attendeeByMemberId.get(m.instructor_id);
      if (existing) {
        nextList.push(existing);
      } else {
        nextList.push({
          member_id: m.instructor_id,
          name: m.name,
          department: m.department,
          rsvp: "ATTENDING",
          responded: false,
        });
      }
    });
    branchStaffRaw.forEach((b) => {
      if (!nextIdSet.has(b.instructor_id)) return;
      const existing = attendeeByMemberId.get(b.instructor_id);
      if (existing) {
        nextList.push(existing);
      } else {
        nextList.push({
          member_id: b.instructor_id,
          name: b.name,
          department: b.branchName,
          rsvp: "ATTENDING",
          responded: false,
        });
      }
    });
    onChange([...nextList, ...unmatchedAttendees]);
  };

  // 직급 체계(레벨) 목록 (Lv.6 수퍼어드민은 실제 재직자가 있을 때만 표시)
  const rankOptions = useMemo(() => {
    const hasSuperAdmin = activeMembers.some(
      (m) => m.rank_code === "SUPER_ADMIN"
    );
    const base = hasSuperAdmin ? HQ_ALL_RANK_LIST : HQ_RANK_LIST;
    return base.map((rk) => {
      const targetMembers = activeMembers.filter(
        (m) => m.rank_code === rk.code
      );
      const selectedCnt = targetMembers.filter((m) =>
        attendeeByMemberId.has(m.instructor_id)
      ).length;
      return {
        ...rk,
        totalCnt: targetMembers.length,
        selectedCnt,
        memberIds: targetMembers.map((m) => m.instructor_id),
      };
    });
  }, [activeMembers, attendeeByMemberId]);

  const toggleRankGroup = (code: HqRankCode) => {
    if (readOnly) return;
    const grp = rankOptions.find((r) => r.code === code);
    if (!grp || grp.memberIds.length === 0) return;

    const nextSet = new Set(attendeeByMemberId.keys());
    const allSelected = grp.memberIds.every((id) => nextSet.has(id));
    if (allSelected) {
      grp.memberIds.forEach((id) => nextSet.delete(id));
    } else {
      grp.memberIds.forEach((id) => nextSet.add(id));
    }
    applySelectedMemberIds(nextSet);
  };

  // 조직도 트리 평탄화 + 미등록 부서 자동 보완
  const normalizedNodes = useMemo(
    () => normalizeOrgNodes(orgNodes),
    [orgNodes]
  );

  const orgRows = useMemo(() => {
    const flat = buildFlatOrgTreeOptions(normalizedNodes, activeMembers, {
      includeHiddenSystemNodes: false,
      excludeRetired: true,
    });
    const knownOrgNames = new Set(flat.map((f) => f.name));
    const extras: typeof flat = [];

    activeMembers.forEach((m) => {
      const dept = (m.department || "미지정").trim() || "미지정";
      if (dept === "대표" && knownOrgNames.has("대표")) return;
      if (!knownOrgNames.has(dept)) {
        knownOrgNames.add(dept);
        extras.push({
          id: `extra-org-${dept}`,
          name: dept,
          parent_id: null,
          depth: 0,
          is_hidden: false,
          hasChildren: false,
          memberCount: 0,
          indentedLabel: dept,
        });
      }
    });

    const allOrgs = [...flat, ...extras];

    // 부모-자식 ID 매핑 (하위 조직 포함 선택용)
    const childrenIdsMap = new Map<string, string[]>();
    allOrgs.forEach((o) => {
      if (o.parent_id) {
        const arr = childrenIdsMap.get(o.parent_id) || [];
        arr.push(o.id);
        childrenIdsMap.set(o.parent_id, arr);
      }
    });

    const orgById = new Map(allOrgs.map((o) => [o.id, o]));

    // 각 조직의 직속 구성원 매칭
    const directMembersByOrgId = new Map<string, HqMember[]>();
    allOrgs.forEach((o) => {
      const list = activeMembers
        .filter((m) => {
          const dept = (m.department || "미지정").trim() || "미지정";
          if (o.name === "대표" && m.rank_code === "CEO") return true;
          if (dept === o.name) return true;
          const subOrgs = m.profile_extra?.org_assignments || [];
          return subOrgs.some((a) => !a.is_primary && a.org_name === o.name);
        })
        .sort((a, b) => {
          const lvDiff = getRankLevel(b.rank_code) - getRankLevel(a.rank_code);
          if (lvDiff !== 0) return lvDiff;
          return a.name.localeCompare(b.name, "ko");
        });
      directMembersByOrgId.set(o.id, list);
    });

    // 특정 조직의 대상 구성원 ID 집합 (하위 조직 포함 옵션 반영)
    const getScopeMemberIds = (orgId: string): string[] => {
      const ids = new Set<string>();
      const collect = (cid: string) => {
        (directMembersByOrgId.get(cid) || []).forEach((m) =>
          ids.add(m.instructor_id)
        );
        if (includeSubOrgs) {
          (childrenIdsMap.get(cid) || []).forEach(collect);
        }
      };
      collect(orgId);
      return Array.from(ids);
    };

    return allOrgs.map((o) => {
      const directMembers = directMembersByOrgId.get(o.id) || [];
      const scopeMemberIds = getScopeMemberIds(o.id);
      const selectedInScope = scopeMemberIds.filter((id) =>
        attendeeByMemberId.has(id)
      ).length;
      const hasSubOrgs = (childrenIdsMap.get(o.id) || []).length > 0;
      void orgById;
      return {
        ...o,
        hasSubOrgs,
        directMembers,
        scopeMemberIds,
        selectedInScope,
      };
    });
  }, [normalizedNodes, activeMembers, includeSubOrgs, attendeeByMemberId]);

  const qLower = searchQuery.trim().toLowerCase();

  const visibleOrgRows = useMemo(() => {
    if (!qLower) {
      // 구성원이 있거나 하위 부서가 있는 조직 표시
      return orgRows.filter(
        (r) => r.directMembers.length > 0 || r.scopeMemberIds.length > 0
      );
    }
    return orgRows
      .map((r) => {
        const orgNameMatch = r.name.toLowerCase().includes(qLower);
        const matchedDirect = orgNameMatch
          ? r.directMembers
          : r.directMembers.filter(
              (m) =>
                m.name.toLowerCase().includes(qLower) ||
                (m.job_title || "").toLowerCase().includes(qLower) ||
                (m.department || "").toLowerCase().includes(qLower)
            );
        return {
          ...r,
          directMembers: matchedDirect,
          _matched: orgNameMatch || matchedDirect.length > 0,
        };
      })
      .filter((r) => r._matched);
  }, [orgRows, qLower]);

  const toggleExpandOrg = (orgId: string) => {
    setExpandedOrgIds((prev) => {
      const next = new Set(prev);
      if (next.has(orgId)) next.delete(orgId);
      else next.add(orgId);
      return next;
    });
  };

  const expandAll = () => {
    setExpandedOrgIds(new Set(visibleOrgRows.map((r) => r.id)));
  };

  const collapseAll = () => {
    setExpandedOrgIds(new Set());
  };

  const toggleOrgSelection = (scopeIds: string[]) => {
    if (readOnly || scopeIds.length === 0) return;
    const nextSet = new Set(attendeeByMemberId.keys());
    const allSelected = scopeIds.every((id) => nextSet.has(id));
    if (allSelected) {
      scopeIds.forEach((id) => nextSet.delete(id));
    } else {
      scopeIds.forEach((id) => nextSet.add(id));
    }
    applySelectedMemberIds(nextSet);
  };

  const toggleIndividualMember = (memberId: string) => {
    if (readOnly) return;
    const nextSet = new Set(attendeeByMemberId.keys());
    if (nextSet.has(memberId)) {
      nextSet.delete(memberId);
    } else {
      nextSet.add(memberId);
    }
    applySelectedMemberIds(nextSet);
  };

  const isAllActiveSelected =
    activeMembers.length > 0 &&
    activeMembers.every((m) => attendeeByMemberId.has(m.instructor_id));

  // 타 지점 그룹핑 + 검색 필터링
  const branchGroups = useMemo(() => {
    const byBranch = new Map<string, BranchStaffItem[]>();
    branchStaffRaw.forEach((b) => {
      const arr = byBranch.get(b.branchName) || [];
      arr.push(b);
      byBranch.set(b.branchName, arr);
    });

    const sortedNames = Array.from(byBranch.keys()).sort((a, b) =>
      a.localeCompare(b, "ko")
    );

    return sortedNames
      .map((bName) => {
        const allInBranch = (byBranch.get(bName) || []).sort((a, b) => {
          const oa = ACADEMY_POS_ORDER[a.positionLabel] || 99;
          const ob = ACADEMY_POS_ORDER[b.positionLabel] || 99;
          if (oa !== ob) return oa - ob;
          return a.name.localeCompare(b.name, "ko");
        });

        const branchMatches = bName.toLowerCase().includes(qLower);
        const visibleStaff = !qLower
          ? allInBranch
          : branchMatches
            ? allInBranch
            : allInBranch.filter(
                (s) =>
                  s.name.toLowerCase().includes(qLower) ||
                  s.positionLabel.toLowerCase().includes(qLower) ||
                  s.deptLabel.toLowerCase().includes(qLower)
              );

        const allIds = allInBranch.map((s) => s.instructor_id);
        const selectedCnt = allIds.filter((id) =>
          attendeeByMemberId.has(id)
        ).length;

        return {
          branchName: bName,
          allIds,
          totalCnt: allInBranch.length,
          selectedCnt,
          visibleStaff,
          _matched: !qLower || branchMatches || visibleStaff.length > 0,
        };
      })
      .filter((g) => g._matched);
  }, [branchStaffRaw, qLower, attendeeByMemberId]);

  const totalSelectedBranchCount = useMemo(
    () =>
      branchStaffRaw.filter((b) => attendeeByMemberId.has(b.instructor_id))
        .length,
    [branchStaffRaw, attendeeByMemberId]
  );

  const toggleExpandBranch = (branchName: string) => {
    setExpandedBranchNames((prev) => {
      const next = new Set(prev);
      if (next.has(branchName)) next.delete(branchName);
      else next.add(branchName);
      return next;
    });
  };

  const rsvpSummary = useMemo(() => {
    let attending = 0;
    let maybe = 0;
    let declined = 0;
    let pending = 0;
    attendees.forEach((a) => {
      if (a.responded === false) {
        pending += 1;
      } else if (a.rsvp === "ATTENDING") {
        attending += 1;
      } else if (a.rsvp === "MAYBE") {
        maybe += 1;
      } else if (a.rsvp === "DECLINED") {
        declined += 1;
      } else {
        pending += 1;
      }
    });
    return { attending, maybe, declined, pending };
  }, [attendees]);

  return (
    <div className="space-y-3">
      {/* 1) 헤더 & 전체 선택/초기화 바 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-bold text-slate-700">
            참석 구성원 ({attendees.length}명 선택됨)
          </span>
          {showRsvpStatus && attendees.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 text-[10px] font-bold">
              <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                참석 {rsvpSummary.attending}
              </span>
              <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200">
                미정 {rsvpSummary.maybe}
              </span>
              <span className="px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200">
                불참 {rsvpSummary.declined}
              </span>
              {rsvpSummary.pending > 0 && (
                <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 border border-slate-200">
                  미응답 {rsvpSummary.pending}
                </span>
              )}
            </div>
          )}
        </div>

        {!readOnly && (
          <div className="flex items-center gap-2.5 text-[11px] font-bold">
            <button
              type="button"
              onClick={() => {
                const nextSet = new Set(attendeeByMemberId.keys());
                if (isAllActiveSelected) {
                  activeMembers.forEach((m) => nextSet.delete(m.instructor_id));
                } else {
                  activeMembers.forEach((m) => nextSet.add(m.instructor_id));
                }
                applySelectedMemberIds(nextSet);
              }}
              className="text-brand hover:underline"
            >
              {isAllActiveSelected ? "본부 전체 해제" : "본부 재직자 전체 선택"}
            </button>
            {attendees.length > 0 && !isAllActiveSelected && (
              <>
                <span className="text-slate-300">|</span>
                <button
                  type="button"
                  onClick={() => onChange([])}
                  className="text-slate-400 hover:text-rose-600"
                >
                  초기화
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {!readOnly && (
        <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 space-y-3">
          {/* 2) 직급 체계(레벨) 일괄 선택 바 */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[11px] font-bold text-slate-600">
                🎖️ 직급 체계(레벨)별 일괄 선택
              </span>
              <span className="text-[10px] text-slate-400 font-medium">
                직급 클릭 시 해당 레벨 구성원이 일괄 추가·해제됩니다
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {rankOptions.map((rk) => {
                const disabled = rk.totalCnt === 0;
                const allSel = rk.totalCnt > 0 && rk.selectedCnt === rk.totalCnt;
                const someSel = rk.selectedCnt > 0 && !allSel;

                return (
                  <button
                    key={rk.code}
                    type="button"
                    disabled={disabled}
                    onClick={() => toggleRankGroup(rk.code)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-[11px] font-bold transition-all ${
                      disabled
                        ? "bg-slate-100/60 border-slate-200 text-slate-300 cursor-not-allowed"
                        : allSel
                          ? "bg-brand text-white border-brand shadow-2xs"
                          : someSel
                            ? "bg-blue-50 text-brand border-brand/40"
                            : "bg-white text-slate-700 border-slate-200 hover:border-slate-300"
                    }`}
                  >
                    <span
                      className={`w-3.5 h-3.5 rounded flex items-center justify-center text-[9px] font-black border ${
                        allSel
                          ? "bg-white text-brand border-white"
                          : someSel
                            ? "bg-brand text-white border-brand"
                            : "border-slate-300 bg-white text-transparent"
                      }`}
                    >
                      {allSel ? "✓" : someSel ? "−" : ""}
                    </span>
                    <span>
                      Lv.{rk.level} {rk.shortLabel}
                    </span>
                    <span
                      className={`text-[10px] ${
                        allSel ? "text-blue-100" : "text-slate-400"
                      }`}
                    >
                      ({rk.selectedCnt}/{rk.totalCnt})
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 3) 조직도 아코디언 검색 · 옵션 바 */}
          <div className="pt-2.5 border-t border-slate-200/80 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-bold text-slate-600">
                  🏢 조직도 부서 아코디언
                </span>
                <label className="inline-flex items-center gap-1 text-[11px] text-slate-500 font-semibold cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeSubOrgs}
                    onChange={(e) => setIncludeSubOrgs(e.target.checked)}
                    className="rounded border-slate-300 w-3.5 h-3.5"
                  />
                  <span>상위 부서 체크 시 하위 조직 포함</span>
                </label>
              </div>

              <div className="flex items-center gap-2 text-[11px] font-semibold text-slate-500">
                <button
                  type="button"
                  onClick={expandAll}
                  className="hover:text-slate-800"
                >
                  모두 펼치기
                </button>
                <span className="text-slate-300">·</span>
                <button
                  type="button"
                  onClick={collapseAll}
                  className="hover:text-slate-800"
                >
                  모두 접기
                </button>
              </div>
            </div>

            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">
                🔍
              </span>
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="부서명, 구성원 이름, 직책 검색..."
                className="w-full pl-8 pr-7 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium text-slate-800 focus:border-brand outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-xs text-slate-400 hover:text-slate-700"
                >
                  ✕
                </button>
              )}
            </div>

            {/* 조직도 아코디언 트리 목록 */}
            <div className="max-h-56 overflow-y-auto rounded-xl border border-slate-200 bg-white divide-y divide-slate-100 custom-scroll">
              {visibleOrgRows.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-400 font-semibold">
                  조건에 맞는 부서 또는 구성원이 없습니다.
                </div>
              ) : (
                visibleOrgRows.map((org) => {
                  const isExpanded =
                    Boolean(qLower) || expandedOrgIds.has(org.id);
                  const totalScope = org.scopeMemberIds.length;
                  const allOrgSel =
                    totalScope > 0 && org.selectedInScope === totalScope;
                  const someOrgSel = org.selectedInScope > 0 && !allOrgSel;

                  return (
                    <div key={org.id}>
                      {/* 부서 헤더 행 */}
                      <div
                        style={{
                          paddingLeft: `${Math.min(org.depth, 4) * 16 + 10}px`,
                        }}
                        className="pr-3 py-2 flex items-center justify-between gap-2 hover:bg-slate-50/90 transition-colors"
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <button
                            type="button"
                            onClick={() => toggleExpandOrg(org.id)}
                            disabled={org.directMembers.length === 0}
                            title={
                              org.directMembers.length > 0
                                ? "소속 구성원 펼치기/접기"
                                : "직속 구성원 없음"
                            }
                            className={`w-5 h-5 rounded flex items-center justify-center text-[11px] font-bold transition-colors shrink-0 ${
                              org.directMembers.length > 0
                                ? "text-slate-500 hover:bg-slate-200/70"
                                : "text-slate-200 cursor-default"
                            }`}
                          >
                            {org.directMembers.length > 0
                              ? isExpanded
                                ? "▾"
                                : "▸"
                              : "·"}
                          </button>

                          {/* 부서 일괄 체크박스 */}
                          <button
                            type="button"
                            disabled={totalScope === 0}
                            onClick={() =>
                              toggleOrgSelection(org.scopeMemberIds)
                            }
                            className="flex items-center gap-2 min-w-0 text-left group"
                          >
                            <span
                              className={`w-4 h-4 rounded flex items-center justify-center text-[10px] font-black border transition-colors shrink-0 ${
                                allOrgSel
                                  ? "bg-brand border-brand text-white"
                                  : someOrgSel
                                    ? "bg-blue-50 border-brand text-brand"
                                    : "bg-white border-slate-300 text-transparent group-hover:border-slate-400"
                              }`}
                            >
                              {allOrgSel ? "✓" : someOrgSel ? "−" : ""}
                            </span>
                            <span className="text-xs font-bold text-slate-800 truncate">
                              {org.name}
                            </span>
                            {org.hasSubOrgs && includeSubOrgs && (
                              <span className="text-[10px] text-slate-400 font-medium shrink-0">
                                (하위포함)
                              </span>
                            )}
                          </button>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                              org.selectedInScope > 0
                                ? "bg-blue-50 text-brand"
                                : "bg-slate-100 text-slate-500"
                            }`}
                          >
                            {org.selectedInScope} / {totalScope}명
                          </span>
                          {org.directMembers.length > 0 && (
                            <button
                              type="button"
                              onClick={() => toggleExpandOrg(org.id)}
                              className="text-[11px] font-semibold text-slate-400 hover:text-slate-700"
                            >
                              {isExpanded ? "접기" : `개별 선택 (${org.directMembers.length})`}
                            </button>
                          )}
                        </div>
                      </div>

                      {/* 펼쳐진 직속 구성원 개별 체크 리스트 */}
                      {isExpanded && org.directMembers.length > 0 && (
                        <div
                          style={{
                            paddingLeft: `${Math.min(org.depth, 4) * 16 + 34}px`,
                          }}
                          className="pr-3 pb-2.5 pt-1 bg-slate-50/60 border-t border-slate-100/80 grid grid-cols-1 sm:grid-cols-2 gap-1.5"
                        >
                          {org.directMembers.map((m) => {
                            const att = attendeeByMemberId.get(m.instructor_id);
                            const isChecked = Boolean(att);
                            const rkMeta = getRankMeta(m.rank_code);
                            const rsvpKey: HqMeetingRsvpStatus | "PENDING" =
                              att
                                ? att.responded === false
                                  ? "PENDING"
                                  : att.rsvp
                                : "PENDING";

                            return (
                              <button
                                key={`${org.id}-${m.instructor_id}`}
                                type="button"
                                onClick={() =>
                                  toggleIndividualMember(m.instructor_id)
                                }
                                className={`px-2.5 py-1.5 rounded-lg border text-left flex items-center justify-between gap-2 transition-all ${
                                  isChecked
                                    ? "bg-white border-brand shadow-2xs"
                                    : "bg-white/70 border-slate-200/80 hover:border-slate-300"
                                }`}
                              >
                                <div className="flex items-center gap-2 min-w-0">
                                  <span
                                    className={`w-3.5 h-3.5 rounded flex items-center justify-center text-[9px] font-black border shrink-0 ${
                                      isChecked
                                        ? "bg-brand border-brand text-white"
                                        : "bg-white border-slate-300 text-transparent"
                                    }`}
                                  >
                                    ✓
                                  </span>
                                  <span className="text-xs font-bold text-slate-800 truncate">
                                    {m.name}
                                  </span>
                                  <span className="text-[10px] font-semibold text-slate-400 truncate">
                                    Lv.{rkMeta.level}{" "}
                                    {m.job_title || rkMeta.defaultTitle}
                                  </span>
                                </div>

                                {showRsvpStatus && att && (
                                  <span
                                    className={`px-1.5 py-0.5 rounded border text-[9px] font-extrabold shrink-0 ${RSVP_BADGE[rsvpKey].cls}`}
                                  >
                                    {RSVP_BADGE[rsvpKey].label}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* 3-2) 타 지점(가맹점·직영학원) 참석 인원 아코디언 — 기본 닫힘 */}
          <div className="pt-2.5 border-t border-slate-200/80">
            <button
              type="button"
              onClick={() => setOtherBranchesOpen((v) => !v)}
              className="w-full px-3 py-2.5 rounded-xl border border-indigo-200/80 bg-indigo-50/55 hover:bg-indigo-50 flex items-center justify-between gap-2 text-left transition-colors"
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-extrabold text-indigo-700 shrink-0">
                  {Boolean(qLower && branchGroups.length > 0) ||
                  otherBranchesOpen
                    ? "▾"
                    : "▸"}
                </span>
                <span className="text-xs font-extrabold text-slate-800 truncate">
                  🏫 타 지점 인원 추가
                </span>
                <span className="text-[11px] font-semibold text-slate-500 shrink-0">
                  {loadingBranches && branchStaffRaw.length === 0
                    ? "(불러오는 중...)"
                    : `(${branchGroups.length}개 지점 · ${branchStaffRaw.length}명)`}
                </span>
                {totalSelectedBranchCount > 0 && (
                  <span className="px-2 py-0.5 rounded-full bg-indigo-600 text-white text-[10px] font-extrabold shrink-0">
                    선택 {totalSelectedBranchCount}명
                  </span>
                )}
              </div>
              <span className="text-[11px] font-bold text-indigo-700 shrink-0">
                {Boolean(qLower && branchGroups.length > 0) || otherBranchesOpen
                  ? "접기"
                  : "열어서 선택"}
              </span>
            </button>

            {(otherBranchesOpen || Boolean(qLower && branchGroups.length > 0)) && (
              <div className="mt-2 space-y-1.5">
                {branchGroups.length > 1 && (
                  <div className="flex items-center justify-end gap-2 px-1 text-[11px] font-semibold text-slate-500">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedBranchNames(
                          new Set(branchGroups.map((g) => g.branchName))
                        )
                      }
                      className="hover:text-slate-800"
                    >
                      지점 모두 펼치기
                    </button>
                    <span className="text-slate-300">·</span>
                    <button
                      type="button"
                      onClick={() => setExpandedBranchNames(new Set())}
                      className="hover:text-slate-800"
                    >
                      지점 모두 접기
                    </button>
                  </div>
                )}

                <div className="max-h-60 overflow-y-auto rounded-xl border border-indigo-200/70 bg-white divide-y divide-slate-100 custom-scroll">
                  {loadingBranches && branchStaffRaw.length === 0 ? (
                    <div className="py-6 text-center text-xs text-slate-400 font-semibold">
                      타 지점 구성원 목록을 불러오는 중입니다...
                    </div>
                  ) : branchGroups.length === 0 ? (
                    <div className="py-6 text-center text-xs text-slate-400 font-semibold">
                      표시할 타 지점 구성원이 없습니다.
                    </div>
                  ) : (
                    branchGroups.map((grp) => {
                      const isBrExpanded =
                        Boolean(qLower) ||
                        expandedBranchNames.has(grp.branchName);
                      const allBrSel =
                        grp.totalCnt > 0 && grp.selectedCnt === grp.totalCnt;
                      const someBrSel = grp.selectedCnt > 0 && !allBrSel;

                      return (
                        <div key={grp.branchName}>
                          <div className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-indigo-50/30 transition-colors">
                            <div className="flex items-center gap-2 min-w-0 flex-1">
                              <button
                                type="button"
                                onClick={() =>
                                  toggleExpandBranch(grp.branchName)
                                }
                                className="w-5 h-5 rounded flex items-center justify-center text-[11px] font-bold text-slate-500 hover:bg-slate-200/70 shrink-0"
                              >
                                {isBrExpanded ? "▾" : "▸"}
                              </button>

                              <button
                                type="button"
                                onClick={() => toggleOrgSelection(grp.allIds)}
                                className="flex items-center gap-2 min-w-0 text-left group"
                              >
                                <span
                                  className={`w-4 h-4 rounded flex items-center justify-center text-[10px] font-black border transition-colors shrink-0 ${
                                    allBrSel
                                      ? "bg-indigo-600 border-indigo-600 text-white"
                                      : someBrSel
                                        ? "bg-indigo-50 border-indigo-600 text-indigo-700"
                                        : "bg-white border-slate-300 text-transparent group-hover:border-slate-400"
                                  }`}
                                >
                                  {allBrSel ? "✓" : someBrSel ? "−" : ""}
                                </span>
                                <span className="text-xs font-bold text-slate-800 truncate">
                                  🏫 {grp.branchName}
                                </span>
                              </button>
                            </div>

                            <div className="flex items-center gap-2 shrink-0">
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                  grp.selectedCnt > 0
                                    ? "bg-indigo-50 text-indigo-700"
                                    : "bg-slate-100 text-slate-500"
                                }`}
                              >
                                {grp.selectedCnt} / {grp.totalCnt}명
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  toggleExpandBranch(grp.branchName)
                                }
                                className="text-[11px] font-semibold text-slate-400 hover:text-slate-700"
                              >
                                {isBrExpanded
                                  ? "접기"
                                  : `개별 선택 (${grp.visibleStaff.length})`}
                              </button>
                            </div>
                          </div>

                          {isBrExpanded && grp.visibleStaff.length > 0 && (
                            <div className="pl-9 pr-3 pb-2.5 pt-1 bg-indigo-50/25 border-t border-slate-100/80 grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                              {grp.visibleStaff.map((st) => {
                                const att = attendeeByMemberId.get(
                                  st.instructor_id
                                );
                                const isChecked = Boolean(att);
                                const rsvpKey: HqMeetingRsvpStatus | "PENDING" =
                                  att
                                    ? att.responded === false
                                      ? "PENDING"
                                      : att.rsvp
                                    : "PENDING";

                                return (
                                  <button
                                    key={`${grp.branchName}-${st.instructor_id}`}
                                    type="button"
                                    onClick={() =>
                                      toggleIndividualMember(st.instructor_id)
                                    }
                                    className={`px-2.5 py-1.5 rounded-lg border text-left flex items-center justify-between gap-2 transition-all ${
                                      isChecked
                                        ? "bg-white border-indigo-600 shadow-2xs"
                                        : "bg-white/80 border-slate-200/80 hover:border-slate-300"
                                    }`}
                                  >
                                    <div className="flex items-center gap-2 min-w-0">
                                      <span
                                        className={`w-3.5 h-3.5 rounded flex items-center justify-center text-[9px] font-black border shrink-0 ${
                                          isChecked
                                            ? "bg-indigo-600 border-indigo-600 text-white"
                                            : "bg-white border-slate-300 text-transparent"
                                        }`}
                                      >
                                        ✓
                                      </span>
                                      <span className="text-xs font-bold text-slate-800 truncate">
                                        {st.name}
                                      </span>
                                      <span className="text-[10px] font-semibold text-slate-400 truncate">
                                        {st.positionLabel}
                                        {st.deptLabel
                                          ? ` · ${st.deptLabel}`
                                          : ""}
                                      </span>
                                    </div>

                                    {showRsvpStatus && att && (
                                      <span
                                        className={`px-1.5 py-0.5 rounded border text-[9px] font-extrabold shrink-0 ${RSVP_BADGE[rsvpKey].cls}`}
                                      >
                                        {RSVP_BADGE[rsvpKey].label}
                                      </span>
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 4) 선택된 참석 구성원 요약 칩 & 응답 상태 배지 */}
      {attendees.length > 0 ? (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {attendees.map((att, idx) => {
            const rsvpKey: HqMeetingRsvpStatus | "PENDING" =
              att.responded === false ? "PENDING" : att.rsvp;
            return (
              <span
                key={`${att.member_id || att.name}-${idx}`}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-200 text-xs font-bold text-slate-800"
              >
                <span>{att.name}</span>
                {att.department && (
                  <span className="text-[10px] font-medium text-slate-500">
                    {att.department}
                  </span>
                )}
                {showRsvpStatus && (
                  <span
                    className={`px-1.5 py-0.2 rounded border text-[9px] font-extrabold ${RSVP_BADGE[rsvpKey].cls}`}
                  >
                    {RSVP_BADGE[rsvpKey].label}
                  </span>
                )}
                {!readOnly && (
                  <button
                    type="button"
                    onClick={() =>
                      onChange(
                        attendees.filter(
                          (_, itemIdx) => itemIdx !== idx
                        )
                      )
                    }
                    title="참석자 제외"
                    className="text-slate-400 hover:text-rose-600 text-[11px] leading-none ml-0.5"
                  >
                    ×
                  </button>
                )}
              </span>
            );
          })}
        </div>
      ) : (
        <p className="text-[11px] text-slate-400 font-medium">
          선택된 참석 구성원이 없습니다. 직급 레벨 또는 부서 아코디언에서 참석자를 선택해 주세요.
        </p>
      )}
    </div>
  );
}
