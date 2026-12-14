// src/lib/hq/hqSignupVerification.ts
// =============================================================================
// 본부 셀프 회원가입 — 휴대폰 SMS 인증번호(OTP) 발송·검증 및 인증 토큰 발급
//  - 인증번호는 해시로만 KV 저장(5분 유효, 재발송 45초 쿨다운, 오입력 5회 제한)
//  - 검증 성공 시 '해당 번호 소유 확인' 서명 토큰(30분 유효)을 발급하여
//    최종 가입 요청 시 동일 번호인지 서버에서 재검증
// =============================================================================
import crypto from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { SolapiMessageService } from "solapi";
import { readHqKvPayload, writeHqKvPayload } from "@/lib/hq/hqKvStoreServer";
import { isVirtualEmail, virtualEmailCandidates } from "@/lib/virtualEmail";

const SIGNUP_CODE_KV_KEY = "hq_signup_phone_codes_v1";
const CODE_TTL_MS = 5 * 60 * 1000;
const RESEND_COOLDOWN_MS = 45 * 1000;
const MAX_VERIFY_ATTEMPTS = 5;
const VERIFIED_TOKEN_TTL_MS = 30 * 60 * 1000;

interface StoredSignupCode {
  phone: string;
  codeHash: string;
  expiresAt: number;
  sentAt: number;
  attempts: number;
}

type SignupCodeStore = Record<string, StoredSignupCode>;

export class HqSignupVerifyError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

import { getCleanSupabaseServiceRoleKey } from "../supabaseEnvSanitizer";

function getSigningSecret(): string {
  const secret =
    process.env.SUPABASE_JWT_SECRET ||
    getCleanSupabaseServiceRoleKey() ||
    "";
  if (!secret) {
    throw new HqSignupVerifyError(
      "서버 인증 설정(SUPABASE_JWT_SECRET)이 누락되었습니다. 관리자에게 문의해 주세요.",
      500
    );
  }
  return secret;
}

function hashCode(phone: string, code: string): string {
  return crypto
    .createHash("sha256")
    .update(`hq-signup:${phone}:${code}`)
    .digest("hex");
}

export function cleanPhoneDigits(raw: unknown): string {
  return String(raw || "").replace(/[^0-9]/g, "");
}

export function formatPhoneDashed(clean: string): string {
  if (clean.length === 11) {
    return `${clean.slice(0, 3)}-${clean.slice(3, 7)}-${clean.slice(7)}`;
  }
  if (clean.length === 10) {
    return `${clean.slice(0, 3)}-${clean.slice(3, 6)}-${clean.slice(6)}`;
  }
  return clean;
}

export function normalizeRealEmail(raw: unknown): string {
  return String(raw || "").trim().toLowerCase();
}

export function isValidRealEmailFormat(email: string): boolean {
  const clean = normalizeRealEmail(email);
  if (!clean || clean.length > 254) return false;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) return false;
  if (isVirtualEmail(clean)) return false;
  return true;
}

/** Solapi 문자 발송 (본부 공용) */
export async function sendHqSms(to: string, text: string): Promise<void> {
  const apiKey = process.env.SOLAPI_API_KEY || "";
  const apiSecret = process.env.SOLAPI_API_SECRET || "";
  if (!apiKey || !apiSecret) {
    throw new HqSignupVerifyError(
      "서버 SMS 발송 환경변수(SOLAPI_API_KEY / SOLAPI_API_SECRET)가 설정되어 있지 않습니다.",
      500
    );
  }
  const senderPhone = (
    process.env.SOLAPI_SENDER_PHONE ||
    process.env.SOLAPI_SENDER_NUMBER ||
    "025558875"
  ).replace(/[^0-9]/g, "");
  const messageService = new SolapiMessageService(apiKey, apiSecret);
  await messageService.send([{ to, from: senderPhone, text }]);
}

/** 이미 가입(가입대기 포함)된 번호인지 확인 — 본부(@1000math.com)·학원(@logicaclass.com)·레거시(@logica.com) 모두 검사 */
export async function isPhoneAlreadyRegistered(
  supabaseAdmin: SupabaseClient,
  cleanPhone: string
): Promise<boolean> {
  const dashed = formatPhoneDashed(cleanPhone);
  const emailFilters = virtualEmailCandidates(cleanPhone, "HQ")
    .map((e) => `email.eq.${e}`)
    .join(",");
  const { data } = await supabaseAdmin
    .from("instructor")
    .select("instructor_id")
    .or(
      `login_id.eq.${cleanPhone},phone.eq.${dashed},phone.eq.${cleanPhone},${emailFilters}`
    )
    .limit(1);
  return Array.isArray(data) && data.length > 0;
}

/** 이미 가입(가입대기 포함)된 실제 이메일 주소인지 확인 */
export async function isEmailAlreadyRegistered(
  supabaseAdmin: SupabaseClient,
  rawEmail: string,
  excludeInstructorId?: string
): Promise<boolean> {
  const clean = normalizeRealEmail(rawEmail);
  if (!clean) return false;
  let query = supabaseAdmin
    .from("instructor")
    .select("instructor_id")
    .ilike("email", clean)
    .limit(5);
  if (excludeInstructorId) {
    query = query.neq("instructor_id", excludeInstructorId);
  }
  const { data } = await query;
  return Array.isArray(data) && data.length > 0;
}

export async function sendSignupVerificationCode(
  supabaseAdmin: SupabaseClient,
  cleanPhone: string,
  options?: {
    companyName?: string | null;
    isExternalHq?: boolean;
  }
): Promise<{ expiresInSeconds: number }> {
  if (!/^010\d{8}$/.test(cleanPhone)) {
    throw new HqSignupVerifyError(
      "올바른 휴대폰 번호 11자리(010-XXXX-XXXX)를 입력해 주세요."
    );
  }
  if (await isPhoneAlreadyRegistered(supabaseAdmin, cleanPhone)) {
    throw new HqSignupVerifyError(
      "이미 가입되었거나 가입 승인 대기 중인 번호입니다. 로그인 화면을 이용해 주세요."
    );
  }

  const now = Date.now();
  const raw =
    (await readHqKvPayload<SignupCodeStore>(supabaseAdmin, SIGNUP_CODE_KV_KEY)) ||
    {};
  const store: SignupCodeStore = {};
  Object.entries(raw).forEach(([k, v]) => {
    if (v && v.expiresAt > now) store[k] = v;
  });

  const prev = store[cleanPhone];
  if (prev && now - prev.sentAt < RESEND_COOLDOWN_MS) {
    const waitSec = Math.ceil((RESEND_COOLDOWN_MS - (now - prev.sentAt)) / 1000);
    throw new HqSignupVerifyError(
      `인증번호가 이미 발송되었습니다. ${waitSec}초 후에 다시 요청해 주세요.`,
      429
    );
  }

  const rawBrand = String(options?.companyName || "").trim();
  const isExt = Boolean(options?.isExternalHq);
  const smsBrandHeader = isExt
    ? rawBrand || "기업 워크스페이스"
    : rawBrand
      ? rawBrand.includes("HQ")
        ? rawBrand
        : `${rawBrand.replace(/^\(주\)\s*/, "")} HQ`
      : "천종현수학연구소 HQ";

  const code = String(crypto.randomInt(100000, 1000000));
  await sendHqSms(
    cleanPhone,
    `[${smsBrandHeader}]\n${isExt ? "임직원" : "본부 임직원"} 가입 인증번호는 [${code}] 입니다.\n5분 이내에 입력해 주세요.`
  );

  store[cleanPhone] = {
    phone: cleanPhone,
    codeHash: hashCode(cleanPhone, code),
    expiresAt: now + CODE_TTL_MS,
    sentAt: now,
    attempts: 0,
  };
  await writeHqKvPayload(supabaseAdmin, SIGNUP_CODE_KV_KEY, store);
  return { expiresInSeconds: Math.round(CODE_TTL_MS / 1000) };
}

function signToken(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(`hq-signup-verified.${body}`)
    .digest("base64url");
  return `${body}.${sig}`;
}

export async function confirmSignupVerificationCode(
  supabaseAdmin: SupabaseClient,
  cleanPhone: string,
  code: string
): Promise<{ verificationToken: string; verifiedAt: string }> {
  const now = Date.now();
  const store =
    (await readHqKvPayload<SignupCodeStore>(supabaseAdmin, SIGNUP_CODE_KV_KEY)) ||
    {};
  const entry = store[cleanPhone];
  if (!entry) {
    throw new HqSignupVerifyError("인증번호를 먼저 요청해 주세요.");
  }
  if (now > entry.expiresAt) {
    delete store[cleanPhone];
    await writeHqKvPayload(supabaseAdmin, SIGNUP_CODE_KV_KEY, store);
    throw new HqSignupVerifyError(
      "인증번호 유효시간(5분)이 만료되었습니다. 인증번호를 다시 받아 주세요."
    );
  }
  if (entry.attempts >= MAX_VERIFY_ATTEMPTS) {
    delete store[cleanPhone];
    await writeHqKvPayload(supabaseAdmin, SIGNUP_CODE_KV_KEY, store);
    throw new HqSignupVerifyError(
      "인증번호 입력 오류 횟수(5회)를 초과했습니다. 인증번호를 다시 받아 주세요."
    );
  }

  const expected = Buffer.from(entry.codeHash, "hex");
  const actual = Buffer.from(hashCode(cleanPhone, String(code).trim()), "hex");
  const ok =
    expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  if (!ok) {
    entry.attempts += 1;
    store[cleanPhone] = entry;
    await writeHqKvPayload(supabaseAdmin, SIGNUP_CODE_KV_KEY, store);
    throw new HqSignupVerifyError(
      `인증번호가 일치하지 않습니다. (${entry.attempts}/${MAX_VERIFY_ATTEMPTS}회)`
    );
  }

  delete store[cleanPhone];
  await writeHqKvPayload(supabaseAdmin, SIGNUP_CODE_KV_KEY, store);

  const verifiedAt = new Date(now).toISOString();
  return {
    verificationToken: signToken({
      purpose: "hq_signup_phone_verified",
      phone: cleanPhone,
      verifiedAt,
      exp: now + VERIFIED_TOKEN_TTL_MS,
    }),
    verifiedAt,
  };
}

/** 최종 가입 요청 시 인증 토큰 검증 → 인증 완료 시각 반환 */
export function verifySignupPhoneToken(token: string, cleanPhone: string): string {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) {
    throw new HqSignupVerifyError("휴대폰 본인인증을 먼저 완료해 주세요.");
  }
  const expected = crypto
    .createHmac("sha256", getSigningSecret())
    .update(`hq-signup-verified.${body}`)
    .digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new HqSignupVerifyError("유효하지 않은 본인인증 정보입니다. 다시 인증해 주세요.");
  }
  let payload: { purpose?: string; phone?: string; verifiedAt?: string; exp?: number };
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw new HqSignupVerifyError("유효하지 않은 본인인증 정보입니다. 다시 인증해 주세요.");
  }
  if (payload.purpose !== "hq_signup_phone_verified" || payload.phone !== cleanPhone) {
    throw new HqSignupVerifyError("본인인증한 휴대폰 번호와 가입 번호가 일치하지 않습니다.");
  }
  if (!payload.exp || Date.now() > payload.exp) {
    throw new HqSignupVerifyError("본인인증 유효시간(30분)이 지났습니다. 다시 인증해 주세요.");
  }
  return payload.verifiedAt || new Date().toISOString();
}
