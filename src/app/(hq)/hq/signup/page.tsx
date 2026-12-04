// src/app/hq/signup/page.tsx
"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { HQ_DEFAULT_DEPARTMENTS } from "@/lib/hq/constants";
import { useHqHref } from "@/lib/hq/hqRoutes";
import { inferRankCodeFromHrSelection } from "@/lib/hq/orgTreeHelper";
import { isVirtualEmail } from "@/lib/virtualEmail";

interface SignupOrgOption {
  name: string;
  label: string;
  depth: number;
}

function validateRealSignupEmail(raw: string): {
  valid: boolean;
  message: string;
} {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return {
      valid: false,
      message: "품의·결재 승인 및 반려 결과 통보 메일을 수신할 실제 이메일을 입력해 주세요.",
    };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed)) {
    return {
      valid: false,
      message: "올바른 이메일 주소 형식(예: name@company.com)으로 입력해 주세요.",
    };
  }
  if (isVirtualEmail(trimmed)) {
    return {
      valid: false,
      message:
        "시스템 내부 가상 도메인(@1000math.com 등)은 사용할 수 없습니다. 실제 수신 가능한 이메일을 입력해 주세요.",
    };
  }
  return {
    valid: true,
    message: "✓ 사용 가능한 이메일 주소입니다. (별도 이메일 인증 불필요)",
  };
}

export default function HqSignupPage() {
  const router = useRouter();
  const hqHref = useHqHref();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");

  // 휴대폰 본인인증(SMS 인증번호) 상태
  const [codeSent, setCodeSent] = useState(false);
  const [verifyCode, setVerifyCode] = useState("");
  const [verificationToken, setVerificationToken] = useState("");
  const [verifiedPhone, setVerifiedPhone] = useState("");
  const [codeBusy, setCodeBusy] = useState(false);
  const [codeExpireAt, setCodeExpireAt] = useState<number | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const isPhoneVerified =
    Boolean(verificationToken) &&
    verifiedPhone === phone.replace(/[^0-9]/g, "");

  useEffect(() => {
    if (!codeExpireAt || isPhoneVerified) return;
    const t = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [codeExpireAt, isPhoneVerified]);

  const remainSec = codeExpireAt
    ? Math.max(0, Math.ceil((codeExpireAt - nowTick) / 1000))
    : 0;

  const resolveActiveCompanyCode = () => {
    if (companyCode.trim()) return companyCode.trim();
    if (typeof window !== "undefined") {
      return (
        new URLSearchParams(window.location.search).get("company") || ""
      ).trim();
    }
    return "";
  };

  const handleSendCode = async () => {
    const clean = phone.replace(/[^0-9]/g, "");
    if (!/^010\d{8}$/.test(clean)) {
      alert("올바른 휴대폰 번호 11자리(010-XXXX-XXXX)를 입력해 주세요.");
      return;
    }
    const activeCode = resolveActiveCompanyCode();
    const qs = activeCode
      ? `?company=${encodeURIComponent(activeCode)}`
      : "";
    setCodeBusy(true);
    try {
      const res = await fetch(`/api/hq/auth/signup${qs}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "SEND_CODE",
          phone: clean,
          company_code: activeCode || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "인증번호 발송에 실패했습니다.");
      }
      setCodeSent(true);
      setVerifyCode("");
      setVerificationToken("");
      setVerifiedPhone("");
      setCodeExpireAt(
        Date.now() + Number(json.data?.expiresInSeconds || 300) * 1000
      );
      setNowTick(Date.now());
    } catch (err: any) {
      alert(err?.message || "인증번호 발송에 실패했습니다.");
    } finally {
      setCodeBusy(false);
    }
  };

  const handleVerifyCode = async () => {
    const clean = phone.replace(/[^0-9]/g, "");
    if (!/^\d{6}$/.test(verifyCode.trim())) {
      alert("문자로 받은 6자리 인증번호를 입력해 주세요.");
      return;
    }
    setCodeBusy(true);
    try {
      const res = await fetch("/api/hq/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "VERIFY_CODE",
          phone: clean,
          code: verifyCode.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "인증번호 확인에 실패했습니다.");
      }
      setVerificationToken(String(json.data?.verificationToken || ""));
      setVerifiedPhone(clean);
    } catch (err: any) {
      alert(err?.message || "인증번호 확인에 실패했습니다.");
    } finally {
      setCodeBusy(false);
    }
  };

  const [orgOptions, setOrgOptions] = useState<SignupOrgOption[]>(
    HQ_DEFAULT_DEPARTMENTS.map((d) => ({ name: d, label: d, depth: 1 }))
  );
  const [titleOptions, setTitleOptions] = useState<string[]>([
    "사원",
    "연구원",
    "팀장",
    "실장",
  ]);

  const [department, setDepartment] = useState<string>(
    HQ_DEFAULT_DEPARTMENTS[0]
  );
  const [customDept, setCustomDept] = useState("");

  const [jobTitle, setJobTitle] = useState("사원");
  const [customJobTitle, setCustomJobTitle] = useState("");

  const [hasTopAdmin, setHasTopAdmin] = useState(true);
  const [companyCode, setCompanyCode] = useState("");
  const [companyBrandName, setCompanyBrandName] = useState(
    "Enterprise Workspace"
  );
  const [isExternalHq, setIsExternalHq] = useState(false);
  const [isLoading, setIsLoading] = useState(false);

  useEffect(() => {
    const paramCode =
      typeof window !== "undefined"
        ? new URLSearchParams(window.location.search).get("company") || ""
        : "";
    if (paramCode) setCompanyCode(paramCode.trim());
    const qs = paramCode ? `?company=${encodeURIComponent(paramCode.trim())}` : "";

    fetch(`/api/hq/auth/signup${qs}`)
      .then((r) => r.json())
      .then((json) => {
        const d = json?.data;
        if (!d) return;
        if (d.companyName) setCompanyBrandName(String(d.companyName));
        if (d.companyCode && !paramCode) setCompanyCode(String(d.companyCode));
        if (typeof d.isExternalHq === "boolean") setIsExternalHq(d.isExternalHq);
        if (typeof d.hasTopAdmin === "boolean") {
          setHasTopAdmin(d.hasTopAdmin);
        }
        if (Array.isArray(d.orgOptions) && d.orgOptions.length > 0) {
          setOrgOptions(d.orgOptions);
          setDepartment(d.orgOptions[0].name);
        }
        const mergedTitles = Array.from(
          new Set<string>([
            ...(Array.isArray(d.hrPositions) ? d.hrPositions : []),
            ...(Array.isArray(d.hrTitles) ? d.hrTitles : []),
            "사원",
          ])
        ).filter((t) => (d.hasTopAdmin ? t !== "대표" : true));
        if (mergedTitles.length > 0) {
          setTitleOptions(mergedTitles);
          setJobTitle(mergedTitles.includes("사원") ? "사원" : mergedTitles[0]);
        }
      })
      .catch(() => {});
  }, []);

  const formatPhone = (val: string) => {
    const res = val.replace(/[^0-9]/g, "").slice(0, 11);
    if (res.length < 4) return res;
    if (res.length < 8) return `${res.slice(0, 3)}-${res.slice(3)}`;
    return `${res.slice(0, 3)}-${res.slice(3, 7)}-${res.slice(7, 11)}`;
  };

  const emailValidation = validateRealSignupEmail(email);

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();

    const finalDept =
      department === "__CUSTOM__" ? customDept.trim() : department;
    const finalTitle =
      jobTitle === "__CUSTOM__" ? customJobTitle.trim() : jobTitle.trim();
    const cleanEmail = email.trim().toLowerCase();

    if (
      !name.trim() ||
      !phone ||
      !cleanEmail ||
      !password ||
      !finalDept ||
      !finalTitle
    ) {
      alert("모든 필수 항목(성명, 휴대폰 번호, 이메일 주소, 비밀번호, 조직, 직책)을 입력해 주세요.");
      return;
    }
    if (!emailValidation.valid) {
      alert(emailValidation.message);
      return;
    }
    if (!isPhoneVerified) {
      alert("휴대폰 본인인증(인증번호 확인)을 먼저 완료해 주세요.");
      return;
    }
    if (
      password.length < 6 ||
      !/[A-Z]/.test(password) ||
      !/[0-9]/.test(password)
    ) {
      alert("비밀번호는 6자리 이상(영어 대문자, 숫자 포함)으로 입력해 주세요.");
      return;
    }
    if (password !== passwordConfirm) {
      alert("비밀번호와 비밀번호 확인이 일치하지 않습니다.");
      return;
    }

    const inferredRank = hasTopAdmin
      ? "STAFF"
      : inferRankCodeFromHrSelection({
          orgName: finalDept,
          position: finalTitle,
          title: finalTitle,
        });

    setIsLoading(true);
    try {
      const res = await fetch("/api/hq/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          phone,
          email: cleanEmail,
          password,
          password_confirm: passwordConfirm,
          verification_token: verificationToken,
          department: finalDept,
          rank_code: inferredRank,
          job_title: finalTitle,
          company_code: companyCode.trim() || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "계정 생성에 실패했습니다.");
      }

      alert(
        json.data?.pending
          ? "📨 임직원 가입 신청이 접수되었습니다.\n최고 관리자의 승인 후 휴대폰 번호(또는 등록하신 이메일)로 로그인할 수 있으며, 승인되면 안내 문자가 발송됩니다."
          : "🏢 임직원 계정 생성이 완료되었습니다.\n휴대폰 번호(또는 등록하신 이메일)로 로그인하실 수 있습니다."
      );
      const loginTarget = companyCode.trim()
        ? `/hq/login?company=${encodeURIComponent(companyCode.trim())}`
        : "/hq/login";
      router.replace(hqHref(loginTarget));
    } catch (error: any) {
      alert(`가입 실패: ${error?.message || "오류가 발생했습니다."}`);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-950 p-4 py-10">
      <div className="bg-white p-8 sm:p-10 rounded-3xl shadow-2xl w-full max-w-lg relative overflow-hidden border border-slate-200">
        <div className="absolute top-0 left-0 w-full h-2 bg-gradient-to-r from-brand via-blue-600 to-indigo-600" />

        <div className="text-center mb-7">
          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-blue-50 border border-blue-200 text-brand text-xs font-extrabold mb-2.5">
            <span>👤</span>
            <span>임직원 계정 등록</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight">
            {companyBrandName}{" "}
            {!isExternalHq && <span className="text-brand">HQ</span>}
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 mt-1.5 font-medium">
            소속 임직원 전용 그룹웨어 계정 등록
          </p>
        </div>

        <form onSubmit={handleSignup} className="space-y-4 text-sm">
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              성명 <span className="text-rose-500">*</span>
            </label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-brand font-bold text-slate-900"
              placeholder="예: 홍길동"
            />
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              휴대폰 번호 (로그인 ID) <span className="text-rose-500">*</span>
            </label>
            <div className="flex gap-2">
              <input
                type="tel"
                required
                value={phone}
                readOnly={isPhoneVerified}
                onChange={(e) => {
                  setPhone(formatPhone(e.target.value));
                  if (verificationToken) {
                    setVerificationToken("");
                    setVerifiedPhone("");
                  }
                }}
                className={`flex-1 min-w-0 px-3.5 py-2.5 border rounded-xl focus:outline-none focus:ring-2 focus:ring-brand font-bold text-slate-900 ${
                  isPhoneVerified
                    ? "bg-emerald-50 border-emerald-300"
                    : "bg-slate-50 border-slate-200"
                }`}
                placeholder="010-0000-0000"
              />
              {isPhoneVerified ? (
                <button
                  type="button"
                  onClick={() => {
                    setVerificationToken("");
                    setVerifiedPhone("");
                    setCodeSent(false);
                    setCodeExpireAt(null);
                  }}
                  className="shrink-0 px-3.5 py-2.5 rounded-xl border border-slate-200 bg-white text-xs font-bold text-slate-600 hover:bg-slate-50"
                >
                  번호 변경
                </button>
              ) : (
                <button
                  type="button"
                  disabled={codeBusy}
                  onClick={handleSendCode}
                  className="shrink-0 px-3.5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold disabled:opacity-50"
                >
                  {codeSent ? "인증번호 재발송" : "인증번호 받기"}
                </button>
              )}
            </div>

            {isPhoneVerified ? (
              <p className="mt-1.5 text-[11.5px] font-bold text-emerald-600">
                ✓ 휴대폰 본인인증이 완료되었습니다.
              </p>
            ) : codeSent ? (
              <div className="mt-2 flex gap-2">
                <div className="relative flex-1 min-w-0">
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    value={verifyCode}
                    onChange={(e) =>
                      setVerifyCode(
                        e.target.value.replace(/[^0-9]/g, "").slice(0, 6)
                      )
                    }
                    className="w-full px-3.5 py-2.5 pr-14 bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-brand font-bold tracking-widest text-slate-900"
                    placeholder="인증번호 6자리"
                  />
                  <span
                    className={`absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-bold tabular-nums ${
                      remainSec > 0 ? "text-rose-500" : "text-slate-400"
                    }`}
                  >
                    {remainSec > 0
                      ? `${Math.floor(remainSec / 60)}:${String(remainSec % 60).padStart(2, "0")}`
                      : "만료"}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={codeBusy || remainSec <= 0}
                  onClick={handleVerifyCode}
                  className="shrink-0 px-3.5 py-2.5 rounded-xl bg-brand hover:bg-brand-hover text-white text-xs font-bold disabled:opacity-50"
                >
                  인증 확인
                </button>
              </div>
            ) : (
              <p className="mt-1.5 text-[11px] text-slate-400">
                본인 명의 휴대폰으로 SMS 인증번호를 받아 인증한 번호로 로그인합니다.
              </p>
            )}
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              이메일 주소 <span className="text-rose-500">*</span>
            </label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
              className={`w-full px-3.5 py-2.5 bg-slate-50 border rounded-xl focus:outline-none focus:ring-2 focus:ring-brand font-bold text-slate-900 ${
                email && !emailValidation.valid
                  ? "border-rose-300"
                  : "border-slate-200"
              }`}
              placeholder="example@company.com"
            />
            <p
              className={`mt-1 text-[11px] ${
                !email
                  ? "text-slate-400 font-medium"
                  : emailValidation.valid
                    ? "text-emerald-600 font-bold"
                    : "text-rose-500 font-bold"
              }`}
            >
              {emailValidation.message}
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                비밀번호 <span className="text-rose-500">*</span>
              </label>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
                className={`w-full px-3.5 py-2.5 bg-slate-50 border rounded-xl focus:outline-none focus:ring-2 focus:ring-brand font-bold text-slate-900 ${
                  password &&
                  (password.length < 6 ||
                    !/[A-Z]/.test(password) ||
                    !/[0-9]/.test(password))
                    ? "border-amber-300"
                    : "border-slate-200"
                }`}
                placeholder="6자리 이상(영어 대문자, 숫자 포함)"
              />
              <p
                className={`mt-1 text-[11px] font-bold ${
                  !password
                    ? "text-slate-400 font-medium"
                    : password.length >= 6 &&
                        /[A-Z]/.test(password) &&
                        /[0-9]/.test(password)
                      ? "text-emerald-600"
                      : "text-amber-600"
                }`}
              >
                {!password
                  ? "6자리 이상(영어 대문자, 숫자 포함)"
                  : password.length >= 6 &&
                      /[A-Z]/.test(password) &&
                      /[0-9]/.test(password)
                    ? "✓ 사용 가능한 비밀번호 형식입니다."
                    : "6자리 이상(영어 대문자, 숫자 포함)으로 입력해 주세요."}
              </p>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                비밀번호 확인 <span className="text-rose-500">*</span>
              </label>
              <input
                type="password"
                required
                value={passwordConfirm}
                onChange={(e) => setPasswordConfirm(e.target.value)}
                autoComplete="new-password"
                className={`w-full px-3.5 py-2.5 bg-slate-50 border rounded-xl focus:outline-none focus:ring-2 focus:ring-brand font-bold text-slate-900 ${
                  passwordConfirm && passwordConfirm !== password
                    ? "border-rose-300"
                    : "border-slate-200"
                }`}
                placeholder="비밀번호 다시 입력"
              />
              {passwordConfirm && (
                <p
                  className={`mt-1 text-[11px] font-bold ${
                    passwordConfirm === password
                      ? "text-emerald-600"
                      : "text-rose-500"
                  }`}
                >
                  {passwordConfirm === password
                    ? "✓ 비밀번호가 일치합니다."
                    : "비밀번호가 일치하지 않습니다."}
                </p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                소속 조직 <span className="text-rose-500">*</span>
              </label>
              <select
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
                className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-brand font-bold text-slate-900"
              >
                {orgOptions.map((opt) => (
                  <option key={opt.name} value={opt.name}>
                    {opt.label}
                  </option>
                ))}
                <option value="__CUSTOM__">+ 직접 입력</option>
              </select>
              {department === "__CUSTOM__" && (
                <input
                  type="text"
                  required
                  value={customDept}
                  onChange={(e) => setCustomDept(e.target.value)}
                  className="w-full mt-2 px-3.5 py-2 bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-brand font-bold text-slate-900"
                  placeholder="소속 조직명 직접 입력"
                />
              )}
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                직위 · 직책 <span className="text-rose-500">*</span>
              </label>
              <select
                value={jobTitle}
                onChange={(e) => setJobTitle(e.target.value)}
                className="w-full px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-brand font-bold text-slate-900"
              >
                {titleOptions.map((ttl) => (
                  <option key={ttl} value={ttl}>
                    {ttl}
                  </option>
                ))}
                <option value="__CUSTOM__">+ 직접 입력</option>
              </select>
              {jobTitle === "__CUSTOM__" && (
                <input
                  type="text"
                  required
                  value={customJobTitle}
                  onChange={(e) => setCustomJobTitle(e.target.value)}
                  className="w-full mt-2 px-3.5 py-2 bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-brand font-bold text-slate-900"
                  placeholder="직위·직책 직접 입력"
                />
              )}
            </div>
          </div>

          <button
            type="submit"
            disabled={isLoading || !isPhoneVerified || !emailValidation.valid}
            className="w-full bg-brand hover:bg-brand-hover text-white font-bold py-3.5 rounded-xl shadow-lg transition-colors mt-3 disabled:opacity-50"
          >
            {isLoading
              ? "가입 신청 중..."
              : !isPhoneVerified
                ? "휴대폰 본인인증 후 가입 신청"
                : hasTopAdmin
                  ? `${isExternalHq ? "" : "본부 "}임직원 가입 신청 (관리자 승인 필요)`
                  : `${isExternalHq ? "" : "본부 "}구성원 계정 생성 완료`}
          </button>
        </form>

        <div className="mt-6 pt-5 border-t border-slate-100 text-center">
          <p className="text-xs text-slate-500 font-semibold">
            이미 계정이 있으신가요?{" "}
            <button
              type="button"
              onClick={() => {
                const activeCode = resolveActiveCompanyCode();
                router.push(
                  hqHref(
                    activeCode
                      ? `/hq/login?company=${encodeURIComponent(activeCode)}`
                      : "/hq/login"
                  )
                );
              }}
              className="text-brand font-bold hover:underline ml-1"
            >
              로그인하기
            </button>
          </p>
        </div>
      </div>
    </div>
  );
}
