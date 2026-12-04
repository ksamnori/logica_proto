// src/components/hq/members/MemberFormModal.tsx
"use client";

import React, { useEffect, useMemo, useState } from "react";
import { useOptionalHqShell } from "@/components/hq/HqShellContext";
import {
  getRankMeta,
  HQ_EMPLOYMENT_TYPES,
  HQ_RANK_LIST,
} from "@/lib/hq/constants";
import { hqFetch } from "@/lib/hq/clientApi";
import {
  buildFlatOrgTreeOptions,
  getRegisteredOrgNames,
} from "@/lib/hq/orgTreeHelper";
import type { HqMember, HqRankCode, HqWorkStatus } from "@/lib/hq/types";

interface Props {
  isOpen: boolean;
  mode: "create" | "edit";
  member?: HqMember | null;
  isHrManager: boolean;
  existingDepartments: string[];
  onClose: () => void;
  onSaved: () => void;
}

export default function MemberFormModal({
  isOpen,
  mode,
  member,
  isHrManager,
  existingDepartments,
  onClose,
  onSaved,
}: Props) {
  const [saving, setSaving] = useState(false);

  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [email, setEmail] = useState("");
  const [employeeNo, setEmployeeNo] = useState("");
  const [department, setDepartment] = useState<string>("집필팀");
  const [rankCode, setRankCode] = useState<HqRankCode>("STAFF");
  const [jobTitle, setJobTitle] = useState("사원");
  const [isDeptHead, setIsDeptHead] = useState(false);
  const [employmentType, setEmploymentType] = useState("정규직");
  const [workStatus, setWorkStatus] = useState<HqWorkStatus>("재직");
  const [isGhost, setIsGhost] = useState(false);
  const [hireDate, setHireDate] = useState("");
  const [resignDate, setResignDate] = useState("");
  const [annualTotal, setAnnualTotal] = useState("15");
  const [annualUsed, setAnnualUsed] = useState("0");
  const [bankName, setBankName] = useState("");
  const [bankAccount, setBankAccount] = useState("");
  const [accountHolder, setAccountHolder] = useState("");
  const [extensionNo, setExtensionNo] = useState("");
  const [emergencyContact, setEmergencyContact] = useState("");
  const [address, setAddress] = useState("");
  const [jobDescription, setJobDescription] = useState("");
  const [hrMemo, setHrMemo] = useState("");

  const shell = useOptionalHqShell();
  const extraSettings = shell?.companySettings?.extra_settings;
  const empNoLocked = Boolean(extraSettings?.emp_no_locked);
  const hasAutoEmpPolicy = (extraSettings?.emp_no_policies?.length || 0) > 0;

  const orgTreeOptions = useMemo(
    () =>
      buildFlatOrgTreeOptions(extraSettings?.org_chart_nodes, [], {
        includeHiddenSystemNodes: false,
        excludeRetired: true,
      }),
    [extraSettings?.org_chart_nodes]
  );

  const deptOptions = useMemo(
    () => getRegisteredOrgNames(extraSettings?.org_chart_nodes),
    [extraSettings?.org_chart_nodes]
  );

  const titleSuggestions = useMemo(
    () =>
      Array.from(
        new Set([
          ...(extraSettings?.hr_positions || []),
          ...(extraSettings?.hr_titles || []),
        ])
      ),
    [extraSettings?.hr_positions, extraSettings?.hr_titles]
  );

  const jobSuggestions = useMemo(
    () => extraSettings?.hr_jobs || [],
    [extraSettings?.hr_jobs]
  );

  const formatPhone = (val: string) => {
    const d = val.replace(/[^0-9]/g, "").slice(0, 11);
    if (d.length < 4) return d;
    if (d.length < 8) return `${d.slice(0, 3)}-${d.slice(3)}`;
    return `${d.slice(0, 3)}-${d.slice(3, 7)}-${d.slice(7)}`;
  };

  useEffect(() => {
    if (!isOpen) return;
    const today = new Date().toISOString().slice(0, 10);
    if (mode === "create" || !member) {
      setName("");
      setPhone("");
      setPassword("");
      setEmail("");
      setEmployeeNo("");
      setDepartment(
        deptOptions.find((d) => d !== "대표") || deptOptions[0] || "집필팀"
      );
      setRankCode("STAFF");
      setJobTitle("사원");
      setIsDeptHead(false);
      setEmploymentType("정규직");
      setWorkStatus("재직");
      setIsGhost(false);
      setHireDate(today);
      setResignDate("");
      setAnnualTotal("15");
      setAnnualUsed("0");
      setBankName("");
      setBankAccount("");
      setAccountHolder("");
      setExtensionNo("");
      setEmergencyContact("");
      setAddress("");
      setJobDescription("");
      setHrMemo("");
    } else {
      setName(member.name);
      setPhone(member.phone || "");
      setPassword("");
      setEmail(member.email || "");
      setEmployeeNo(member.employee_no || "");
      setDepartment(
        deptOptions.includes(member.department)
          ? member.department
          : deptOptions.find((d) => d !== "대표") || deptOptions[0] || "집필팀"
      );
      setRankCode(member.rank_code);
      setJobTitle(member.job_title);
      setIsDeptHead(member.is_dept_head);
      setEmploymentType(member.employment_type || "정규직");
      setWorkStatus(member.work_status || "재직");
      setIsGhost(Boolean(member.is_ghost));
      setHireDate(member.hire_date || "");
      setResignDate(member.resign_date || "");
      setAnnualTotal(String(member.annual_leave_total ?? 15));
      setAnnualUsed(String(member.annual_leave_used ?? 0));
      setBankName(member.bank_name || "");
      setBankAccount(member.bank_account || "");
      setAccountHolder(member.account_holder || member.name);
      setExtensionNo(member.extension_no || "");
      setEmergencyContact(member.emergency_contact || "");
      setAddress(member.address || "");
      setJobDescription(member.job_description || "");
      setHrMemo(member.hr_memo || "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, mode, member]);

  if (!isOpen) return null;

  const handleRankChange = (next: HqRankCode) => {
    setRankCode(next);
    const meta = getRankMeta(next);
    setJobTitle(meta.defaultTitle);
    if (next === "TEAM_LEAD" || next === "DIRECTOR" || next === "CEO") {
      setIsDeptHead(true);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const finalDept = department || "집필팀";

    setSaving(true);
    try {
      if (mode === "create") {
        await hqFetch("/api/hq/members", {
          method: "POST",
          body: {
            name,
            phone,
            password,
            email,
            employee_no: employeeNo,
            department: finalDept,
            rank_code: rankCode,
            job_title: jobTitle,
            is_dept_head: isDeptHead,
            employment_type: employmentType,
            hire_date: hireDate,
            annual_leave_total: Number(annualTotal || 15),
            bank_name: bankName,
            bank_account: bankAccount,
            account_holder: accountHolder || name,
            extension_no: extensionNo,
            emergency_contact: emergencyContact,
            address,
            job_description: jobDescription,
            hr_memo: hrMemo,
            ...(isHrManager
              ? { profile_extra: { is_ghost: isGhost } }
              : {}),
          },
        });
        alert(`✅ [${name}] 구성원이 본부 HR 시스템에 등록되었습니다.`);
      } else if (member) {
        await hqFetch("/api/hq/members", {
          method: "PATCH",
          body: {
            instructor_id: member.instructor_id,
            name,
            phone,
            email,
            employee_no: employeeNo,
            department: finalDept,
            rank_code: rankCode,
            job_title: jobTitle,
            is_dept_head: isDeptHead,
            employment_type: employmentType,
            work_status: workStatus,
            hire_date: hireDate || null,
            resign_date: resignDate || null,
            annual_leave_total: Number(annualTotal || 0),
            annual_leave_used: Number(annualUsed || 0),
            bank_name: bankName,
            bank_account: bankAccount,
            account_holder: accountHolder,
            extension_no: extensionNo,
            emergency_contact: emergencyContact,
            address,
            job_description: jobDescription,
            hr_memo: hrMemo,
            ...(isHrManager
              ? { profile_extra: { is_ghost: isGhost } }
              : {}),
          },
        });
        alert("✅ 인사 정보가 저장되었습니다.");
      }
      onSaved();
      onClose();
    } catch (err: any) {
      alert(err?.message || "저장 중 오류가 발생했습니다.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <div className="bg-white w-full max-w-2xl rounded-2xl shadow-2xl border border-slate-200 flex flex-col max-h-[90vh] overflow-hidden">
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between shrink-0">
          <div>
            <h3 className="text-base font-bold">
              {mode === "create"
                ? "➕ 본부 신규 구성원 등록"
                : `👤 ${member?.name} 구성원 인사 정보 수정`}
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              {isHrManager
                ? "부서·직급·부서장 설정은 전자결재 결재선 자동 배정에 즉시 반영됩니다."
                : "연락처·주소·경비정산 계좌 등 본인 셀프서비스 정보를 수정합니다."}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-white text-2xl leading-none font-bold"
          >
            &times;
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="p-6 overflow-y-auto space-y-5 custom-scroll flex-1 text-[13px]"
        >
          {/* 1. 기본 계정 정보 */}
          <section className="space-y-3">
            <h4 className="text-xs font-bold text-slate-500 uppercase tracking-wider border-b border-slate-100 pb-1.5">
              기본 계정 · 연락처
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  이름 <span className="text-rose-500">*</span>
                </label>
                <input
                  required
                  disabled={!isHrManager}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 font-bold text-slate-800 disabled:bg-slate-100"
                  placeholder="홍길동"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  휴대폰 번호 {mode === "create" && "(로그인 ID)"}{" "}
                  <span className="text-rose-500">*</span>
                </label>
                <input
                  required={mode === "create"}
                  value={phone}
                  maxLength={13}
                  onChange={(e) => setPhone(formatPhone(e.target.value))}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 font-bold text-slate-800"
                  placeholder="010-1234-5678"
                />
              </div>

              {mode === "create" && (
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    초기 비밀번호 (6자리 이상) <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-300 font-bold text-slate-800"
                    placeholder="초기 비밀번호 입력"
                  />
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  이메일 주소 (결재 결과 수신)
                </label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 font-medium text-slate-800"
                  placeholder="example@company.com"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  내선번호 / 직통번호
                </label>
                <input
                  value={extensionNo}
                  onChange={(e) => setExtensionNo(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 font-medium text-slate-800"
                  placeholder="예: 내선 204"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  비상연락망
                </label>
                <input
                  value={emergencyContact}
                  onChange={(e) => setEmergencyContact(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 font-medium text-slate-800"
                  placeholder="예: 배우자 010-0000-0000"
                />
              </div>
            </div>
          </section>

          {/* 2. 조직 · 직급 · 결재권한 (HR 관리자 전용 편집) */}
          {isHrManager && (
            <section className="space-y-3 bg-slate-50 p-4 rounded-2xl border border-slate-200">
              <h4 className="text-xs font-bold text-brand uppercase tracking-wider">
                인사 발령 · 직급 · 결재선 권한 (HR 관리자 전용)
              </h4>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    소속 조직 (조직도 기준)
                  </label>
                  <select
                    value={department}
                    onChange={(e) => setDepartment(e.target.value)}
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-300 bg-white font-bold text-slate-800"
                  >
                    {orgTreeOptions.map((opt) => (
                      <option key={opt.id} value={opt.name}>
                        {opt.indentedLabel}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    본부 직급 단계 (결재 레벨)
                  </label>
                  <select
                    value={rankCode}
                    onChange={(e) => handleRankChange(e.target.value as HqRankCode)}
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-300 bg-white font-bold text-slate-800"
                  >
                    {HQ_RANK_LIST.map((r) => (
                      <option key={r.code} value={r.code}>
                        {r.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    호칭 · 직책명 (화면/결재란 표시)
                  </label>
                  <input
                    list="hq-member-title-suggestions"
                    value={jobTitle}
                    onChange={(e) => setJobTitle(e.target.value)}
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-300 bg-white font-bold text-slate-800"
                    placeholder="예: 수석연구원, 편집팀장, 대표이사"
                  />
                  {titleSuggestions.length > 0 && (
                    <datalist id="hq-member-title-suggestions">
                      {titleSuggestions.map((t) => (
                        <option key={t} value={t} />
                      ))}
                    </datalist>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    사번{" "}
                    {mode === "edit" && empNoLocked && Boolean(member?.employee_no) && (
                      <span className="text-[11px] text-amber-600 font-bold">
                        (🔒 사번 수정 잠금 중)
                      </span>
                    )}
                  </label>
                  <input
                    disabled={
                      mode === "edit" &&
                      empNoLocked &&
                      Boolean(member?.employee_no)
                    }
                    value={employeeNo}
                    onChange={(e) => setEmployeeNo(e.target.value)}
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-300 bg-white font-medium text-slate-800 disabled:bg-slate-100 disabled:text-slate-500"
                    placeholder={
                      hasAutoEmpPolicy
                        ? "미입력 시 사번 자동 부여 정책으로 생성"
                        : "미입력 시 자동 생성 (HQ-2026-...)"
                    }
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    고용 형태
                  </label>
                  <select
                    value={employmentType}
                    onChange={(e) => setEmploymentType(e.target.value)}
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-300 bg-white font-bold text-slate-800"
                  >
                    {HQ_EMPLOYMENT_TYPES.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </div>

                {mode === "edit" && (
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      재직 상태
                    </label>
                    <select
                      value={workStatus}
                      onChange={(e) => setWorkStatus(e.target.value as HqWorkStatus)}
                      className="w-full px-3.5 py-2 rounded-xl border border-slate-300 bg-white font-bold text-slate-800"
                    >
                      <option value="재직">재직</option>
                      <option value="휴직">휴직</option>
                      <option value="퇴직">퇴직</option>
                    </select>
                  </div>
                )}

                {mode === "edit" && isHrManager && (
                  <div className="sm:col-span-2">
                    <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 bg-slate-50 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={isGhost}
                        onChange={(e) => setIsGhost(e.target.checked)}
                        className="mt-0.5 rounded border-slate-300"
                      />
                      <span className="text-xs leading-relaxed">
                        <b className="font-bold text-slate-800">
                          👻 목록·조직도 숨김 계정 (유령 모드)
                        </b>
                        <span className="block text-[11px] text-slate-500 mt-0.5">
                          체크 시 일반 구성원 디렉토리·조직도·메신저 명단에서 숨겨지며,
                          구성원 관리(관리자)에서만 조회됩니다.
                        </span>
                      </span>
                    </label>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    입사일
                  </label>
                  <input
                    type="date"
                    value={hireDate}
                    onChange={(e) => setHireDate(e.target.value)}
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-300 bg-white font-medium text-slate-800"
                  />
                </div>

                {mode === "edit" && workStatus === "퇴직" && (
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      퇴직일
                    </label>
                    <input
                      type="date"
                      value={resignDate}
                      onChange={(e) => setResignDate(e.target.value)}
                      className="w-full px-3.5 py-2 rounded-xl border border-slate-300 bg-white font-medium text-slate-800"
                    />
                  </div>
                )}

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">
                    연차 부여 일수 (일)
                  </label>
                  <input
                    type="number"
                    step="0.5"
                    min="0"
                    value={annualTotal}
                    onChange={(e) => setAnnualTotal(e.target.value)}
                    className="w-full px-3.5 py-2 rounded-xl border border-slate-300 bg-white font-bold text-slate-800"
                  />
                </div>

                {mode === "edit" && (
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      사용 연차 일수 (일)
                    </label>
                    <input
                      type="number"
                      step="0.5"
                      min="0"
                      value={annualUsed}
                      onChange={(e) => setAnnualUsed(e.target.value)}
                      className="w-full px-3.5 py-2 rounded-xl border border-slate-300 bg-white font-bold text-slate-800"
                    />
                  </div>
                )}
              </div>

              <label className="flex items-center gap-2.5 pt-1 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={isDeptHead}
                  onChange={(e) => setIsDeptHead(e.target.checked)}
                  className="w-4 h-4 accent-brand rounded"
                />
                <span className="text-xs font-bold text-slate-800">
                  소속 부서장(리더)으로 지정 — 부서원 기안 시 1차 결재자로 최우선 자동 배정됩니다.
                </span>
              </label>
            </section>
          )}

          {/* 3. 급여/경비정산 계좌 및 증명서용 정보 */}
          <section className="space-y-3">
            <h4 className="text-xs font-bold text-slate-500 uppercase tracking-wider border-b border-slate-100 pb-1.5">
              급여 · 경비정산 계좌 및 담당 업무
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  은행명
                </label>
                <input
                  value={bankName}
                  onChange={(e) => setBankName(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 font-medium text-slate-800"
                  placeholder="예: 국민은행"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  계좌번호
                </label>
                <input
                  value={bankAccount}
                  onChange={(e) => setBankAccount(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 font-medium text-slate-800"
                  placeholder="- 포함 입력"
                />
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  예금주
                </label>
                <input
                  value={accountHolder}
                  onChange={(e) => setAccountHolder(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 font-medium text-slate-800"
                  placeholder={name || "예금주"}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  담당 직무 요약 (증명서 표기용)
                </label>
                <input
                  list="hq-member-job-suggestions"
                  value={jobDescription}
                  onChange={(e) => setJobDescription(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 font-medium text-slate-800"
                  placeholder="예: 교재 집필, 편집, 디자인, 마케팅"
                />
                {jobSuggestions.length > 0 && (
                  <datalist id="hq-member-job-suggestions">
                    {jobSuggestions.map((j) => (
                      <option key={j} value={j} />
                    ))}
                  </datalist>
                )}
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  거주지 주소 (증명서 표기용)
                </label>
                <input
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 font-medium text-slate-800"
                  placeholder="서울특별시 강남구 ..."
                />
              </div>
            </div>

            {isHrManager && (
              <div>
                <label className="block text-xs font-bold text-amber-700 mb-1">
                  🔒 인사 관리자 비공개 메모 (본인에게 노출되지 않음)
                </label>
                <textarea
                  rows={2}
                  value={hrMemo}
                  onChange={(e) => setHrMemo(e.target.value)}
                  className="w-full px-3.5 py-2 rounded-xl border border-amber-200 bg-amber-50/40 font-medium text-slate-800 resize-none"
                  placeholder="연봉 계약 조건, 발령 이력, 인사 특이사항 메모"
                />
              </div>
            )}
          </section>
        </form>

        <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex justify-end gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-white border border-slate-300 text-slate-600 text-xs font-bold hover:bg-slate-100"
          >
            취소
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={handleSubmit}
            className="px-5 py-2 rounded-xl bg-brand hover:bg-brand-hover text-white text-xs font-bold shadow-sm disabled:opacity-50"
          >
            {saving
              ? "저장 중..."
              : mode === "create"
                ? "본부 구성원 등록"
                : "변경사항 저장"}
          </button>
        </div>
      </div>
    </div>
  );
}
