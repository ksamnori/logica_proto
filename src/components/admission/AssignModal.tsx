// src/components/admission/AssignModal.tsx
"use client";

import { useState, useMemo, useEffect } from "react";
import {
  loadAdmissionAssignCandidatesAction,
  assignAdmissionCandidatesAction,
} from "@/app/actions/admission";

interface AssignModalProps {
  isOpen: boolean;
  onClose: () => void;
  session: any;
  onSuccess: () => void;
  formatGrade: (grade: any) => string;
  getGradeOrder: (g: any) => number;
  tenantId?: string;
}

type AssignTab = "WAITING" | "ENROLLED";
type EnrolledPurpose = "PULL_UP_JOIN" | "LEVEL_JUMP";

const formatDateTime = (isoString: string) => {
  if (!isoString) return "-";
  const d = new Date(isoString);
  if (isNaN(d.getTime())) return "-";
  const yy = String(d.getFullYear()).slice(2);
  const MM = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${yy}.${MM}.${dd} ${hh}:${mm}`;
};

const formatTestDate = (val: any) => {
  if (!val) return "";
  const str = String(val).trim();
  if (str.includes("T")) return str.split("T")[0];
  if (str.length === 8 && !isNaN(Number(str))) {
    return `${str.slice(0, 4)}-${str.slice(4, 6)}-${str.slice(6)}`;
  }
  return str;
};

const formatKoreanGrade = (grade: any) => {
  if (!grade) return "-";
  if (String(grade) === "7") return "7세";
  if (typeof grade === "string" && grade.includes("세")) return grade;
  const num = parseInt(grade, 10);
  if (isNaN(num)) return String(grade);
  if (num >= 1 && num <= 6) return `초${num}`;
  if (num >= 7 && num <= 9) return `중${num - 6}`;
  if (num >= 10 && num <= 12) return `고${num - 9}`;
  return String(grade);
};

const waitingKeyOf = (std: any) => `${std.source}:${std.id}`;

export default function AssignModal({
  isOpen,
  onClose,
  session,
  onSuccess,
  getGradeOrder,
  tenantId,
}: AssignModalProps) {
  const [activeTab, setActiveTab] = useState<AssignTab>("WAITING");
  const [isLoadingList, setIsLoadingList] = useState(false);

  const [waitingStudents, setWaitingStudents] = useState<any[]>([]);
  const [enrolledStudents, setEnrolledStudents] = useState<any[]>([]);
  const [enrolledClasses, setEnrolledClasses] = useState<string[]>([]);

  const [selectedWaitingKeys, setSelectedWaitingKeys] = useState<string[]>([]);
  const [selectedEnrolledIds, setSelectedEnrolledIds] = useState<string[]>([]);
  const [enrolledPurposeMap, setEnrolledPurposeMap] = useState<
    Record<string, EnrolledPurpose>
  >({});

  // 대기생 필터
  const [filterGrade, setFilterGrade] = useState("all");
  const [filterDate, setFilterDate] = useState("all");
  const [searchKeyword, setSearchKeyword] = useState("");

  // 재원생 필터
  const [enrolledClassFilter, setEnrolledClassFilter] = useState("all");
  const [enrolledGradeFilter, setEnrolledGradeFilter] = useState("all");
  const [enrolledSearchKeyword, setEnrolledSearchKeyword] = useState("");

  const [isSubmitting, setIsSubmitting] = useState(false);

  const currentTenantId =
    tenantId ||
    (typeof window !== "undefined"
      ? localStorage.getItem("logica_tenant_id") || ""
      : "");

  useEffect(() => {
    if (isOpen && session?.admission_session_id) {
      setActiveTab("WAITING");
      setFilterGrade("all");
      setFilterDate("all");
      setSearchKeyword("");
      setEnrolledClassFilter("all");
      setEnrolledGradeFilter("all");
      setEnrolledSearchKeyword("");
      setSelectedWaitingKeys([]);
      setSelectedEnrolledIds([]);
      void loadCandidates();
    }
  }, [isOpen, session?.admission_session_id]);

  const loadCandidates = async () => {
    setIsLoadingList(true);
    try {
      const res = await loadAdmissionAssignCandidatesAction(
        String(session.admission_session_id),
        currentTenantId || undefined
      );
      if (!res.success) {
        alert(`오류 발생: ${res.message || "명단을 불러오지 못했습니다."}`);
        return;
      }
      setWaitingStudents(res.waitingStudents || []);
      setEnrolledStudents(res.enrolledStudents || []);
      setEnrolledClasses(res.enrolledClasses || []);

      const initialPurposeMap: Record<string, EnrolledPurpose> = {};
      (res.enrolledStudents || []).forEach((s: any) => {
        initialPurposeMap[String(s.id)] =
          s.suggestedPurpose === "LEVEL_JUMP" ? "LEVEL_JUMP" : "PULL_UP_JOIN";
      });
      setEnrolledPurposeMap(initialPurposeMap);
    } catch (e: any) {
      alert(`오류 발생: ${e?.message || "알 수 없는 오류"}`);
    } finally {
      setIsLoadingList(false);
    }
  };

  // ---------------- 대기생 필터링 ----------------
  const filteredWaiting = useMemo(() => {
    return waitingStudents.filter((s) => {
      const matchGrade =
        filterGrade === "all" || formatKoreanGrade(s.grade) === filterGrade;
      const dateVal = formatTestDate(s.test_date) || "날짜없음";
      const matchDate = filterDate === "all" || dateVal === filterDate;
      const keyword = searchKeyword.toLowerCase().trim();
      const school = s.school || s.school_name || "";
      const phone = s.contact || "";

      const matchKeyword =
        !keyword ||
        (s.student_name && s.student_name.toLowerCase().includes(keyword)) ||
        school.toLowerCase().includes(keyword) ||
        phone.includes(keyword);

      return matchGrade && matchDate && matchKeyword;
    });
  }, [waitingStudents, filterGrade, filterDate, searchKeyword]);

  const uniqueWaitingGrades = useMemo(
    () =>
      Array.from(
        new Set(
          waitingStudents.map((s) => formatKoreanGrade(s.grade)).filter(Boolean)
        )
      ).sort((a, b) => getGradeOrder(a) - getGradeOrder(b)),
    [waitingStudents, getGradeOrder]
  );

  const uniqueWaitingDates = useMemo(
    () =>
      Array.from(
        new Set(
          waitingStudents
            .map((s) => formatTestDate(s.test_date) || "날짜없음")
            .filter((d) => d !== "날짜없음")
        )
      ).sort(),
    [waitingStudents]
  );

  const isAllWaitingChecked =
    filteredWaiting.length > 0 &&
    filteredWaiting.every((s) => selectedWaitingKeys.includes(waitingKeyOf(s)));

  const toggleWaitingCheck = (key: string) =>
    setSelectedWaitingKeys((prev) =>
      prev.includes(key) ? prev.filter((i) => i !== key) : [...prev, key]
    );

  const toggleAllWaiting = (checked: boolean) => {
    if (checked) {
      const next = new Set([
        ...selectedWaitingKeys,
        ...filteredWaiting.map(waitingKeyOf),
      ]);
      setSelectedWaitingKeys(Array.from(next));
    } else {
      const filteredSet = new Set(filteredWaiting.map(waitingKeyOf));
      setSelectedWaitingKeys(
        selectedWaitingKeys.filter((k) => !filteredSet.has(k))
      );
    }
  };

  // ---------------- 재원생 필터링 ----------------
  const hasUnassignedClassStudents = useMemo(
    () => enrolledStudents.some((s) => !s.classNames || s.classNames.length === 0),
    [enrolledStudents]
  );

  const uniqueEnrolledGrades = useMemo(
    () =>
      Array.from(
        new Set(
          enrolledStudents.map((s) => formatKoreanGrade(s.grade)).filter(Boolean)
        )
      ).sort((a, b) => getGradeOrder(a) - getGradeOrder(b)),
    [enrolledStudents, getGradeOrder]
  );

  const filteredEnrolled = useMemo(() => {
    return enrolledStudents.filter((s) => {
      const classList: string[] = Array.isArray(s.classNames) ? s.classNames : [];
      const matchClass =
        enrolledClassFilter === "all"
          ? true
          : enrolledClassFilter === "__NONE__"
            ? classList.length === 0
            : classList.includes(enrolledClassFilter);

      const matchGrade =
        enrolledGradeFilter === "all" ||
        formatKoreanGrade(s.grade) === enrolledGradeFilter;

      const keyword = enrolledSearchKeyword.toLowerCase().trim();
      const school = String(s.school_name || "").toLowerCase();
      const phone = String(s.contact || "");
      const classJoined = classList.join(" ").toLowerCase();

      const matchKeyword =
        !keyword ||
        String(s.student_name || "").toLowerCase().includes(keyword) ||
        classJoined.includes(keyword) ||
        school.includes(keyword) ||
        phone.includes(keyword);

      return matchClass && matchGrade && matchKeyword;
    });
  }, [
    enrolledStudents,
    enrolledClassFilter,
    enrolledGradeFilter,
    enrolledSearchKeyword,
  ]);

  const isAllEnrolledChecked =
    filteredEnrolled.length > 0 &&
    filteredEnrolled.every((s) => selectedEnrolledIds.includes(String(s.id)));

  const toggleEnrolledCheck = (id: string) =>
    setSelectedEnrolledIds((prev) =>
      prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]
    );

  const toggleAllEnrolled = (checked: boolean) => {
    if (checked) {
      const next = new Set([
        ...selectedEnrolledIds,
        ...filteredEnrolled.map((s) => String(s.id)),
      ]);
      setSelectedEnrolledIds(Array.from(next));
    } else {
      const filteredSet = new Set(filteredEnrolled.map((s) => String(s.id)));
      setSelectedEnrolledIds(
        selectedEnrolledIds.filter((id) => !filteredSet.has(id))
      );
    }
  };

  const setStudentPurpose = (
    studentId: string,
    purpose: EnrolledPurpose,
    autoSelect = true
  ) => {
    setEnrolledPurposeMap((prev) => ({ ...prev, [studentId]: purpose }));
    if (autoSelect) {
      setSelectedEnrolledIds((prev) =>
        prev.includes(studentId) ? prev : [...prev, studentId]
      );
    }
  };

  const applyBulkPurposeToSelected = (purpose: EnrolledPurpose) => {
    const targetIds =
      selectedEnrolledIds.length > 0
        ? selectedEnrolledIds
        : filteredEnrolled.map((s) => String(s.id));
    if (targetIds.length === 0) return;
    setEnrolledPurposeMap((prev) => {
      const next = { ...prev };
      targetIds.forEach((id) => {
        next[id] = purpose;
      });
      return next;
    });
  };

  const totalSelectedCount =
    selectedWaitingKeys.length + selectedEnrolledIds.length;

  const submitAssign = async () => {
    if (totalSelectedCount === 0) {
      return alert("배정할 학생을 최소 1명 선택해주세요.");
    }
    if (!currentTenantId) {
      return alert("소속 지점 정보가 없습니다. 다시 로그인 해주세요.");
    }

    setIsSubmitting(true);
    try {
      const tempIds = waitingStudents
        .filter(
          (w) =>
            w.source === "temp" && selectedWaitingKeys.includes(waitingKeyOf(w))
        )
        .map((w) => w.rawId ?? w.id);

      const waitingStudentIds = waitingStudents
        .filter(
          (w) =>
            w.source === "student" &&
            selectedWaitingKeys.includes(waitingKeyOf(w))
        )
        .map((w) => String(w.id));

      const enrolledItems = selectedEnrolledIds.map((studentId) => ({
        studentId,
        purpose: enrolledPurposeMap[studentId] || "PULL_UP_JOIN",
      }));

      const res = await assignAdmissionCandidatesAction({
        sessionId: String(session.admission_session_id),
        examId: session.exam_id || null,
        tempIds,
        waitingStudentIds,
        enrolledItems,
        clientTenantId: currentTenantId,
      });

      if (!res.success) {
        throw new Error(res.message || "배정 처리에 실패했습니다.");
      }

      const parts: string[] = [];
      if (tempIds.length + waitingStudentIds.length > 0) {
        parts.push(`신규/대기생 ${tempIds.length + waitingStudentIds.length}명`);
      }
      if (enrolledItems.length > 0) {
        parts.push(`재원생 ${enrolledItems.length}명`);
      }

      alert(
        `🎉 총 ${res.assignedCount}명(${parts.join(", ")})이 진단평가에 성공적으로 배정되었습니다!`
      );
      onSuccess();
      onClose();
    } catch (e: any) {
      alert(`❌ 오류: ${e?.message || "배정 중 오류가 발생했습니다."}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm flex justify-center items-center z-50 p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl overflow-hidden flex flex-col h-[780px] max-h-[92vh]">
        {/* 헤더 */}
        <div className="bg-[#002864] text-white px-5 py-4 flex justify-between items-center shrink-0">
          <div>
            <h3 className="font-bold text-lg flex items-center gap-2">
              👨‍🎓 진단평가 응시생 배정하기
            </h3>
            <p className="text-blue-200 text-xs mt-0.5">
              [{session.title}] 일정에 신규 대기생 또는 재원생을 배정합니다.
            </p>
          </div>
          <button
            onClick={onClose}
            className="text-slate-300 hover:text-white transition-colors text-2xl leading-none"
          >
            &times;
          </button>
        </div>

        {/* 상단 탭 전환 (신규 대기생 vs 재원생 배정) */}
        <div className="grid grid-cols-2 bg-slate-100 p-1.5 gap-1.5 border-b border-slate-200 shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab("WAITING")}
            className={`py-2.5 px-3 rounded-xl text-sm font-extrabold flex items-center justify-center gap-2 transition-all ${
              activeTab === "WAITING"
                ? "bg-white text-[#002864] shadow-sm border border-slate-200/80"
                : "text-slate-500 hover:text-slate-700 hover:bg-white/50"
            }`}
          >
            <span>👨‍🎓 신규 / 입학 대기생</span>
            <span className="text-xs px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-600">
              {waitingStudents.length}
            </span>
            {selectedWaitingKeys.length > 0 && (
              <span className="text-xs px-1.5 py-0.5 rounded-full bg-[#002864] text-white">
                선택 {selectedWaitingKeys.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("ENROLLED")}
            className={`py-2.5 px-3 rounded-xl text-sm font-extrabold flex items-center justify-center gap-2 transition-all ${
              activeTab === "ENROLLED"
                ? "bg-white text-teal-800 shadow-sm border border-teal-200"
                : "text-slate-500 hover:text-slate-700 hover:bg-white/50"
            }`}
          >
            <span>🏫 재원생 배정 (특강 합류 · 과정 점프)</span>
            <span className="text-xs px-1.5 py-0.5 rounded-full bg-slate-100 text-slate-600">
              {enrolledStudents.length}
            </span>
            {selectedEnrolledIds.length > 0 && (
              <span className="text-xs px-1.5 py-0.5 rounded-full bg-teal-600 text-white">
                선택 {selectedEnrolledIds.length}
              </span>
            )}
          </button>
        </div>

        {activeTab === "WAITING" ? (
          <>
            {/* 대기생 필터 바 */}
            <div className="p-3 bg-white border-b border-slate-200 flex gap-2 shrink-0 relative z-10 flex-wrap">
              <select
                value={filterGrade}
                onChange={(e) => setFilterGrade(e.target.value)}
                className="px-3 py-2 bg-slate-50 border border-slate-300 rounded-lg text-sm font-bold text-slate-600 focus:outline-none focus:ring-1 focus:ring-[#002864] w-32"
              >
                <option value="all">🎓 전체 학년</option>
                {uniqueWaitingGrades.map((g) => (
                  <option key={g} value={g as string}>
                    {g}
                  </option>
                ))}
              </select>

              <select
                value={filterDate}
                onChange={(e) => setFilterDate(e.target.value)}
                className="px-3 py-2 bg-slate-50 border border-slate-300 rounded-lg text-sm font-bold text-slate-600 focus:outline-none focus:ring-1 focus:ring-[#002864] w-36"
              >
                <option value="all">🗓️ 전체 날짜</option>
                {uniqueWaitingDates.map((d) => (
                  <option key={d} value={d as string}>
                    {d}
                  </option>
                ))}
              </select>

              <div className="relative flex-1 min-w-[180px]">
                <input
                  type="text"
                  placeholder="이름, 학교, 연락처 검색"
                  value={searchKeyword}
                  onChange={(e) => setSearchKeyword(e.target.value)}
                  className="w-full pl-9 pr-3 py-2 bg-slate-50 border border-slate-300 rounded-lg text-sm font-bold text-slate-700 focus:outline-none focus:ring-1 focus:ring-[#002864] transition-colors"
                />
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
                  🔍
                </span>
              </div>
            </div>

            <div className="p-3 bg-slate-50 border-b border-slate-200 flex justify-between items-center shrink-0">
              <span className="text-sm font-bold text-slate-700">
                검색된 대기생:{" "}
                <span className="text-[#002864]">{filteredWaiting.length}</span>명
              </span>
              <label className="flex items-center space-x-1.5 cursor-pointer text-xs text-slate-600 font-bold bg-white border border-slate-300 px-2.5 py-1.5 rounded hover:bg-slate-50 transition-colors shadow-sm">
                <input
                  type="checkbox"
                  checked={isAllWaitingChecked}
                  onChange={(e) => toggleAllWaiting(e.target.checked)}
                  className="w-3.5 h-3.5 accent-[#002864]"
                />
                <span>현재 목록 전체 선택</span>
              </label>
            </div>

            <div className="flex-1 overflow-y-auto custom-scroll p-4 bg-slate-50">
              {isLoadingList ? (
                <div className="text-center text-slate-400 py-14 font-bold text-sm">
                  명단을 불러오는 중입니다... ⏳
                </div>
              ) : filteredWaiting.length === 0 ? (
                <div className="text-center text-slate-400 py-10 font-bold text-sm">
                  조건에 맞는 대기생이 없습니다.
                </div>
              ) : (
                <div className="space-y-2">
                  {filteredWaiting.map((std) => {
                    const key = waitingKeyOf(std);
                    const sourceBadge =
                      std.source === "temp" ? (
                        <span className="text-[10px] bg-blue-100 text-blue-700 border border-blue-200 px-1.5 py-0.5 rounded font-bold shrink-0">
                          📝 폼제출
                        </span>
                      ) : (
                        <span className="text-[10px] bg-purple-100 text-purple-700 border border-purple-200 px-1.5 py-0.5 rounded font-bold shrink-0">
                          👤 신규생
                        </span>
                      );

                    return (
                      <label
                        key={key}
                        className="flex items-center justify-between p-3 bg-white border border-slate-200 rounded-lg cursor-pointer hover:bg-blue-50 shadow-sm transition-all hover:border-blue-300 gap-2"
                      >
                        <div className="flex items-center space-x-3 min-w-0 flex-1">
                          <input
                            type="checkbox"
                            checked={selectedWaitingKeys.includes(key)}
                            onChange={() => toggleWaitingCheck(key)}
                            className="w-4 h-4 accent-[#002864] shrink-0"
                          />

                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <span className="font-extrabold text-slate-800 text-[14px] shrink-0">
                              {std.student_name}
                            </span>
                            {sourceBadge}
                            <span className="text-[10px] bg-[#002864] text-white px-1.5 py-0.5 rounded font-bold shrink-0">
                              {formatKoreanGrade(std.grade)}
                            </span>

                            <span className="text-slate-200 shrink-0">|</span>
                            <span className="text-[12px] text-slate-600 font-bold truncate">
                              🏫 {std.school_name || "학교미입력"}
                            </span>

                            <span className="text-slate-200 shrink-0 hidden sm:inline-block">
                              |
                            </span>
                            <span className="text-[11px] text-[#002864] font-black shrink-0 hidden sm:inline-block bg-blue-50 px-2 py-0.5 rounded border border-blue-100">
                              📅 {formatTestDate(std.test_date) || "날짜없음"}
                            </span>
                          </div>
                        </div>

                        <div className="flex flex-col items-end gap-1 shrink-0">
                          <div className="text-[11px] font-black text-slate-500 bg-slate-100 px-2 py-1 rounded border border-slate-200">
                            📞 {std.contact}
                          </div>
                          <span className="text-[10px] text-slate-400 font-medium">
                            접수: {formatDateTime(std.created_at)}
                          </span>
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            {/* 재원생 안내 배너 */}
            <div className="px-4 py-2.5 bg-teal-50/80 border-b border-teal-200/80 text-[12px] font-bold text-teal-900 flex items-center gap-2 shrink-0">
              <span>💡</span>
              <span>
                재원생 상태를 그대로 유지한 채 진단평가에 배정합니다. 사전 배정된 진단평가 시험지는 학생용 클리닉 태블릿에 노출되지 않습니다.
              </span>
            </div>

            {/* 재원생 필터 바 */}
            <div className="p-3 bg-white border-b border-slate-200 flex gap-2 shrink-0 relative z-10 flex-wrap">
              <select
                value={enrolledClassFilter}
                onChange={(e) => setEnrolledClassFilter(e.target.value)}
                className="px-3 py-2 bg-slate-50 border border-slate-300 rounded-lg text-sm font-bold text-slate-600 focus:outline-none focus:ring-1 focus:ring-teal-700 min-w-[160px] max-w-[220px]"
              >
                <option value="all">🏫 전체 수강반</option>
                {enrolledClasses.map((cn) => (
                  <option key={cn} value={cn}>
                    {cn}
                  </option>
                ))}
                {hasUnassignedClassStudents && (
                  <option value="__NONE__">수강반 미배정</option>
                )}
              </select>

              <select
                value={enrolledGradeFilter}
                onChange={(e) => setEnrolledGradeFilter(e.target.value)}
                className="px-3 py-2 bg-slate-50 border border-slate-300 rounded-lg text-sm font-bold text-slate-600 focus:outline-none focus:ring-1 focus:ring-teal-700 w-32"
              >
                <option value="all">🎓 전체 학년</option>
                {uniqueEnrolledGrades.map((g) => (
                  <option key={g} value={g as string}>
                    {g}
                  </option>
                ))}
              </select>

              <div className="relative flex-1 min-w-[180px]">
                <input
                  type="text"
                  placeholder="이름, 수강반(풀업/특강 등), 학교, 연락처 검색"
                  value={enrolledSearchKeyword}
                  onChange={(e) => setEnrolledSearchKeyword(e.target.value)}
                  className="w-full pl-9 pr-3 py-2 bg-slate-50 border border-slate-300 rounded-lg text-sm font-bold text-slate-700 focus:outline-none focus:ring-1 focus:ring-teal-700 transition-colors"
                />
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400">
                  🔍
                </span>
              </div>
            </div>

            {/* 재원생 목록 상단 일괄 툴바 */}
            <div className="px-3 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap justify-between items-center gap-2 shrink-0">
              <span className="text-sm font-bold text-slate-700">
                검색된 재원생:{" "}
                <span className="text-teal-700">{filteredEnrolled.length}</span>명
              </span>

              <div className="flex items-center gap-2 flex-wrap">
                <div className="flex items-center gap-1 text-[11px] font-bold text-slate-500">
                  <span>응시목적 일괄적용:</span>
                  <button
                    type="button"
                    onClick={() => applyBulkPurposeToSelected("PULL_UP_JOIN")}
                    className="px-2 py-1 rounded border border-teal-200 bg-teal-50 text-teal-800 hover:bg-teal-100 transition-colors"
                  >
                    특강→정규 합류
                  </button>
                  <button
                    type="button"
                    onClick={() => applyBulkPurposeToSelected("LEVEL_JUMP")}
                    className="px-2 py-1 rounded border border-violet-200 bg-violet-50 text-violet-800 hover:bg-violet-100 transition-colors"
                  >
                    과정 점프(월반)
                  </button>
                </div>

                <label className="flex items-center space-x-1.5 cursor-pointer text-xs text-slate-600 font-bold bg-white border border-slate-300 px-2.5 py-1.5 rounded hover:bg-slate-50 transition-colors shadow-sm">
                  <input
                    type="checkbox"
                    checked={isAllEnrolledChecked}
                    onChange={(e) => toggleAllEnrolled(e.target.checked)}
                    className="w-3.5 h-3.5 accent-teal-700"
                  />
                  <span>현재 목록 전체 선택</span>
                </label>
              </div>
            </div>

            {/* 재원생 카드 리스트 */}
            <div className="flex-1 overflow-y-auto custom-scroll p-4 bg-slate-50">
              {isLoadingList ? (
                <div className="text-center text-slate-400 py-14 font-bold text-sm">
                  재원생 명단을 불러오는 중입니다... ⏳
                </div>
              ) : filteredEnrolled.length === 0 ? (
                <div className="text-center text-slate-400 py-10 font-bold text-sm">
                  조건에 맞는 재원생이 없습니다.
                </div>
              ) : (
                <div className="space-y-2">
                  {filteredEnrolled.map((std) => {
                    const sid = String(std.id);
                    const isChecked = selectedEnrolledIds.includes(sid);
                    const purpose =
                      enrolledPurposeMap[sid] ||
                      std.suggestedPurpose ||
                      "PULL_UP_JOIN";
                    const classList: string[] = Array.isArray(std.classNames)
                      ? std.classNames
                      : [];

                    return (
                      <div
                        key={sid}
                        onClick={() => toggleEnrolledCheck(sid)}
                        className={`flex items-center justify-between p-3 border rounded-lg cursor-pointer shadow-sm transition-all gap-3 ${
                          isChecked
                            ? "bg-teal-50/50 border-teal-400"
                            : "bg-white border-slate-200 hover:bg-slate-50 hover:border-teal-300"
                        }`}
                      >
                        <div className="flex items-center space-x-3 min-w-0 flex-1">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            readOnly
                            className="w-4 h-4 accent-teal-700 shrink-0 pointer-events-none"
                          />

                          <div className="min-w-0 flex-1 flex flex-col gap-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-extrabold text-slate-800 text-[14px] shrink-0">
                                {std.student_name}
                              </span>
                              <span className="text-[10px] bg-slate-800 text-white px-1.5 py-0.5 rounded font-bold shrink-0">
                                {formatKoreanGrade(std.grade)}
                              </span>
                              {classList.length > 0 ? (
                                classList.map((cn) => (
                                  <span
                                    key={cn}
                                    className={`text-[11px] px-1.5 py-0.5 rounded font-bold border shrink-0 ${
                                      /특강|풀업|pull/i.test(cn)
                                        ? "bg-amber-50 text-amber-800 border-amber-200"
                                        : "bg-indigo-50 text-indigo-700 border-indigo-200"
                                    }`}
                                  >
                                    {cn}
                                  </span>
                                ))
                              ) : (
                                <span className="text-[11px] px-1.5 py-0.5 rounded font-bold bg-slate-100 text-slate-500 border border-slate-200">
                                  수강반 미배정
                                </span>
                              )}
                            </div>

                            <div className="flex items-center gap-2 text-[11.5px] text-slate-500 font-semibold truncate">
                              <span>🏫 {std.school_name || "학교미입력"}</span>
                              <span className="text-slate-300">|</span>
                              <span>📞 {std.contact}</span>
                            </div>
                          </div>
                        </div>

                        {/* 응시 목적 선택 세그먼트 */}
                        <div
                          className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200 shrink-0"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() => setStudentPurpose(sid, "PULL_UP_JOIN")}
                            title="풀업 특강 등 수강 중 로지카 정규 과정 합류 목적"
                            className={`px-2.5 py-1.5 rounded-md text-[11.5px] font-extrabold transition-all whitespace-nowrap ${
                              purpose === "PULL_UP_JOIN"
                                ? "bg-teal-600 text-white shadow-sm"
                                : "text-slate-600 hover:text-slate-800"
                            }`}
                          >
                            특강→정규 합류
                          </button>
                          <button
                            type="button"
                            onClick={() => setStudentPurpose(sid, "LEVEL_JUMP")}
                            title="현재 로지카 정규 과정 수강 중 상위 과정 월반(점프) 목적"
                            className={`px-2.5 py-1.5 rounded-md text-[11.5px] font-extrabold transition-all whitespace-nowrap ${
                              purpose === "LEVEL_JUMP"
                                ? "bg-violet-600 text-white shadow-sm"
                                : "text-slate-600 hover:text-slate-800"
                            }`}
                          >
                            과정 점프(월반)
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        )}

        {/* 하단 제출 버튼 */}
        <div className="p-4 bg-white border-t border-slate-200 shrink-0">
          <button
            onClick={submitAssign}
            disabled={isSubmitting || totalSelectedCount === 0}
            className="w-full bg-[#002864] hover:bg-blue-900 text-white font-extrabold py-3.5 rounded-xl shadow-md transition-all text-sm flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isSubmitting
              ? "배정 중... ⏳"
              : `✅ 선택한 응시생 배정 완료하기 (총 ${totalSelectedCount}명${
                  selectedWaitingKeys.length > 0 && selectedEnrolledIds.length > 0
                    ? ` · 대기 ${selectedWaitingKeys.length} / 재원 ${selectedEnrolledIds.length}`
                    : ""
                })`}
          </button>
        </div>
      </div>
    </div>
  );
}
