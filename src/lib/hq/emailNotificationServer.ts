// src/lib/hq/emailNotificationServer.ts
// =============================================================================
// 본부(HQ) 워크플로우(품의·지출·구매·휴가 등 전자결재) 결과 이메일 통보 서버 모듈
//  - 외부 npm 패키지(nodemailer 등) 의존성 없이 Node.js 내장 `net` / `tls` 기반
//    표준 SMTP(465 SSL/TLS · 587 STARTTLS) 및 Resend HTTP API를 모두 지원합니다.
//  - 가상 이메일(@1000math.com, @logicaclass.com, @logica.com) 계정은 자동 제외하며,
//    구성원의 실제 이메일(instructor.email → personal_email → auth.users.email)로 발송합니다.
//  - 멀티테넌트 격리: 외부 분양 기업(EXTERNAL_HQ)은 본사 환경변수(.env) 메일 계정을
//    공유하지 않고 해당 워크스페이스 설정에 등록된 발신 정보만 사용합니다.
// =============================================================================
import crypto from "crypto";
import net from "net";
import tls from "tls";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readCompanySettingsServer } from "./companySettingsServer";
import { APPROVAL_DOC_META } from "./constants";
import { DEFAULT_EMAIL_INTEGRATION_CONFIG } from "./defaultIntegrationSettings";
import {
  getActiveHqWorkspaceTenantId,
  isPrimaryHqTenant,
  normalizeTenantRow,
  PRIMARY_HQ_TENANT_ID,
  type RawTenantRow,
} from "./tenantScopeServer";
import type {
  HqApprovalDocType,
  HqEmailIntegrationConfig,
  HqWorkflowDocMeta,
} from "./types";
import { isVirtualEmail } from "@/lib/virtualEmail";

interface ResolvedEmailTransport {
  mode: "SMTP" | "RESEND";
  fromName: string;
  fromEmail: string;
  smtp?: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    pass: string;
  };
  resendApiKey?: string;
}

export interface ServerEmailEnvStatus {
  hasServerEmailEnv: boolean;
  providerLabel: string;
  senderPreview: string;
}

function cleanEmailAddr(raw?: string | null): string {
  const val = String(raw || "").trim().toLowerCase();
  if (!val || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(val)) return "";
  if (isVirtualEmail(val)) return "";
  return val;
}

function parseFromEnvHeader(rawFrom?: string): { name: string; email: string } {
  const trimmed = String(rawFrom || "").trim();
  if (!trimmed) return { name: "", email: "" };
  const angleMatch = /^(.*)<([^<>]+)>\s*$/.exec(trimmed);
  if (angleMatch) {
    return {
      name: angleMatch[1].trim().replace(/^["']|["']$/g, ""),
      email: angleMatch[2].trim(),
    };
  }
  if (trimmed.includes("@")) {
    return { name: "", email: trimmed };
  }
  return { name: trimmed, email: "" };
}

/** 서버 환경변수(.env)에 기본 메일 발송 설정이 준비되어 있는지 조회 (본사 워크스페이스용) */
export function getServerEmailEnvStatus(tenantId?: string | null): ServerEmailEnvStatus {
  const effectiveTid = String(
    tenantId !== undefined ? tenantId || "" : getActiveHqWorkspaceTenantId() || ""
  ).trim();

  // 외부 분양 기업은 본사 환경변수 메일 서버 정보를 노출·공유하지 않음
  if (effectiveTid && !isPrimaryHqTenant(effectiveTid)) {
    return {
      hasServerEmailEnv: false,
      providerLabel: "",
      senderPreview: "",
    };
  }

  const resendKey = (process.env.HQ_RESEND_API_KEY || process.env.RESEND_API_KEY || "").trim();
  const envFromRaw =
    process.env.HQ_MAIL_FROM ||
    process.env.SMTP_FROM ||
    process.env.MAIL_FROM ||
    process.env.RESEND_FROM_EMAIL ||
    "";
  const parsedFrom = parseFromEnvHeader(envFromRaw);

  if (resendKey) {
    const sender = parsedFrom.email || "onboarding@resend.dev";
    return {
      hasServerEmailEnv: true,
      providerLabel: "Resend API (서버 환경변수)",
      senderPreview: sender,
    };
  }

  const smtpHost = (process.env.HQ_SMTP_HOST || process.env.SMTP_HOST || "").trim();
  const smtpUser = (process.env.HQ_SMTP_USER || process.env.SMTP_USER || "").trim();
  const smtpPass = (process.env.HQ_SMTP_PASS || process.env.SMTP_PASS || "").trim();

  if (smtpHost && smtpUser && smtpPass) {
    const sender = parsedFrom.email || (smtpUser.includes("@") ? smtpUser : "");
    return {
      hasServerEmailEnv: true,
      providerLabel: `SMTP (${smtpHost})`,
      senderPreview: sender || smtpUser,
    };
  }

  return {
    hasServerEmailEnv: false,
    providerLabel: "",
    senderPreview: "",
  };
}

function resolveEmailTransport(
  cfg: HqEmailIntegrationConfig,
  companyName: string,
  isExternalHq: boolean
): ResolvedEmailTransport | null {
  const defaultFromName =
    cfg.from_name?.trim() ||
    (process.env.HQ_MAIL_FROM_NAME || "").trim() ||
    (isExternalHq ? companyName : `${companyName.replace(/^\(주\)\s*/, "")} HQ`);

  // 1) 워크스페이스 설정에서 Resend 직접 지정
  if (cfg.provider === "RESEND") {
    const apiKey = cfg.resend_api_key.trim();
    const fromEmail = cfg.from_email.trim();
    if (!apiKey || !fromEmail) return null;
    return {
      mode: "RESEND",
      fromName: defaultFromName,
      fromEmail,
      resendApiKey: apiKey,
    };
  }

  // 2) 워크스페이스 설정에서 SMTP 직접 지정
  if (cfg.provider === "SMTP") {
    const host = cfg.smtp_host.trim();
    const port = Number(cfg.smtp_port || 465);
    const user = cfg.smtp_user.trim();
    const pass = cfg.smtp_pass.trim();
    const fromEmail =
      cfg.from_email.trim() || (user.includes("@") ? user : "");
    if (!host || !port || !user || !pass || !fromEmail) return null;
    return {
      mode: "SMTP",
      fromName: defaultFromName,
      fromEmail,
      smtp: {
        host,
        port,
        secure: port === 465 ? true : Boolean(cfg.smtp_secure && port !== 587),
        user,
        pass,
      },
    };
  }

  // 3) ENV_AUTO: 본사(Primary HQ)만 서버 환경변수(.env) 사용 허용
  if (isExternalHq) {
    return null;
  }

  const resendKey = (
    process.env.HQ_RESEND_API_KEY ||
    process.env.RESEND_API_KEY ||
    ""
  ).trim();
  const envFromRaw =
    process.env.HQ_MAIL_FROM ||
    process.env.SMTP_FROM ||
    process.env.MAIL_FROM ||
    process.env.RESEND_FROM_EMAIL ||
    "";
  const parsedFrom = parseFromEnvHeader(envFromRaw);
  const resolvedFromName =
    cfg.from_name?.trim() || parsedFrom.name || defaultFromName;

  if (resendKey) {
    const fromEmail =
      cfg.from_email?.trim() || parsedFrom.email || "onboarding@resend.dev";
    return {
      mode: "RESEND",
      fromName: resolvedFromName,
      fromEmail,
      resendApiKey: resendKey,
    };
  }

  const smtpHost = (
    process.env.HQ_SMTP_HOST ||
    process.env.SMTP_HOST ||
    ""
  ).trim();
  const smtpPort = Number(
    process.env.HQ_SMTP_PORT || process.env.SMTP_PORT || 465
  );
  const smtpUser = (
    process.env.HQ_SMTP_USER ||
    process.env.SMTP_USER ||
    ""
  ).trim();
  const smtpPass = (
    process.env.HQ_SMTP_PASS ||
    process.env.SMTP_PASS ||
    ""
  ).trim();
  const smtpSecureEnv = (
    process.env.HQ_SMTP_SECURE ||
    process.env.SMTP_SECURE ||
    ""
  )
    .trim()
    .toLowerCase();

  if (smtpHost && smtpUser && smtpPass) {
    const fromEmail =
      cfg.from_email?.trim() ||
      parsedFrom.email ||
      (smtpUser.includes("@") ? smtpUser : "");
    if (!fromEmail) return null;
    const secure =
      smtpPort === 465
        ? true
        : smtpPort === 587
          ? false
          : smtpSecureEnv
            ? smtpSecureEnv === "true" || smtpSecureEnv === "1"
            : true;
    return {
      mode: "SMTP",
      fromName: resolvedFromName,
      fromEmail,
      smtp: {
        host: smtpHost,
        port: smtpPort,
        secure,
        user: smtpUser,
        pass: smtpPass,
      },
    };
  }

  return null;
}

/* ========================================================================= */
/* 순수 Node.js (net / tls) RFC 5321 SMTP 발송기 + Resend HTTP 발송기         */
/* ========================================================================= */

function encodeMimeHeaderUtf8(text: string): string {
  const clean = text.replace(/[\r\n]+/g, " ").trim();
  if (!clean) return "";
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function wrapBase64Body(rawUtf8: string): string {
  const b64 = Buffer.from(rawUtf8, "utf8").toString("base64");
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    chunks.push(b64.slice(i, i + 76));
  }
  return chunks.join("\r\n");
}

function buildMimeMessage(params: {
  fromName: string;
  fromEmail: string;
  toEmail: string;
  subject: string;
  text: string;
  html: string;
}): string {
  const boundary = `----=_Part_${crypto.randomBytes(12).toString("hex")}`;
  const domain = params.fromEmail.split("@")[1] || "logicaclass.com";
  const messageId = `<${crypto.randomUUID()}@${domain}>`;
  const fromHeader = params.fromName
    ? `${encodeMimeHeaderUtf8(params.fromName)} <${params.fromEmail}>`
    : `<${params.fromEmail}>`;

  const headers = [
    `From: ${fromHeader}`,
    `To: <${params.toEmail}>`,
    `Subject: ${encodeMimeHeaderUtf8(params.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];

  const body = [
    `--${boundary}`,
    `Content-Type: text/plain; charset="UTF-8"`,
    `Content-Transfer-Encoding: base64`,
    ``,
    wrapBase64Body(params.text),
    `--${boundary}`,
    `Content-Type: text/html; charset="UTF-8"`,
    `Content-Transfer-Encoding: base64`,
    ``,
    wrapBase64Body(params.html),
    `--${boundary}--`,
    ``,
  ];

  return [...headers, ``, ...body].join("\r\n");
}

class SmtpLineSession {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = "";
  private currentLines: string[] = [];
  private waiter: ((res: { code: number; message: string }) => void) | null =
    null;
  private rejecter: ((err: Error) => void) | null = null;
  private closedError: Error | null = null;

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.bindSocket(socket);
  }

  private bindSocket(sock: net.Socket | tls.TLSSocket) {
    sock.setEncoding("utf8");
    sock.setTimeout(15000);
    sock.on("data", (chunk: string) => this.onData(chunk));
    sock.on("timeout", () => {
      this.fail(new Error("SMTP 서버 응답 시간(15초)이 초과되었습니다."));
      sock.destroy();
    });
    sock.on("error", (err: Error) => {
      this.fail(err);
    });
    sock.on("close", () => {
      this.fail(new Error("SMTP 서버 연결이 예기치 않게 종료되었습니다."));
    });
  }

  private fail(err: Error) {
    if (!this.closedError) this.closedError = err;
    if (this.rejecter) {
      const rej = this.rejecter;
      this.waiter = null;
      this.rejecter = null;
      rej(err);
    }
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    while (true) {
      const idx = this.buffer.indexOf("\n");
      if (idx < 0) break;
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      this.currentLines.push(line);

      // RFC 5321: 4번째 문자가 공백(' ')이거나 3자리 코드만 있으면 응답 완료
      if (/^\d{3}(?:\s|$)/.test(line)) {
        const code = Number(line.slice(0, 3));
        const fullMsg = this.currentLines.join("\n");
        this.currentLines = [];
        if (this.waiter) {
          const resolve = this.waiter;
          this.waiter = null;
          this.rejecter = null;
          resolve({ code, message: fullMsg });
        }
      }
    }
  }

  readReply(): Promise<{ code: number; message: string }> {
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      this.waiter = resolve;
      this.rejecter = reject;
    });
  }

  async sendCommand(
    cmd: string,
    expectedCodes: number[]
  ): Promise<{ code: number; message: string }> {
    const replyPromise = this.readReply();
    this.socket.write(`${cmd}\r\n`);
    const res = await replyPromise;
    if (!expectedCodes.includes(res.code)) {
      throw new Error(`SMTP 응답 오류 (${res.code}): ${res.message}`);
    }
    return res;
  }

  async upgradeToTls(host: string): Promise<void> {
    const plainSocket = this.socket;
    plainSocket.removeAllListeners("data");
    plainSocket.removeAllListeners("timeout");
    plainSocket.removeAllListeners("error");
    plainSocket.removeAllListeners("close");

    const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const upgraded = tls.connect(
        {
          socket: plainSocket,
          servername: host,
        },
        () => resolve(upgraded)
      );
      upgraded.once("error", reject);
    });

    this.closedError = null;
    this.buffer = "";
    this.currentLines = [];
    this.socket = tlsSocket;
    this.bindSocket(tlsSocket);
  }

  async sendRawData(mimeContent: string): Promise<void> {
    // Dot-stuffing (RFC 5321 section 4.5.2)
    const normalized = mimeContent
      .replace(/\r?\n/g, "\r\n")
      .replace(/(^|\r\n)\./g, "$1..");
    const replyPromise = this.readReply();
    this.socket.write(`${normalized}\r\n.\r\n`);
    const res = await replyPromise;
    if (res.code !== 250) {
      throw new Error(`SMTP 본문 전송 실패 (${res.code}): ${res.message}`);
    }
  }

  close() {
    try {
      this.socket.end();
      this.socket.destroy();
    } catch {
      // ignore
    }
  }
}

async function sendViaSmtp(
  smtp: NonNullable<ResolvedEmailTransport["smtp"]>,
  mail: {
    fromName: string;
    fromEmail: string;
    toEmail: string;
    subject: string;
    text: string;
    html: string;
  }
): Promise<void> {
  const initialSocket = await new Promise<net.Socket | tls.TLSSocket>(
    (resolve, reject) => {
      const onErr = (err: Error) => reject(err);
      if (smtp.secure) {
        const s = tls.connect(
          {
            host: smtp.host,
            port: smtp.port,
            servername: smtp.host,
          },
          () => {
            s.removeListener("error", onErr);
            resolve(s);
          }
        );
        s.once("error", onErr);
      } else {
        const s = net.createConnection(
          { host: smtp.host, port: smtp.port },
          () => {
            s.removeListener("error", onErr);
            resolve(s);
          }
        );
        s.once("error", onErr);
      }
    }
  );

  const session = new SmtpLineSession(initialSocket);
  try {
    const greeting = await session.readReply();
    if (greeting.code !== 220) {
      throw new Error(`SMTP 초기 연결 실패 (${greeting.code}): ${greeting.message}`);
    }

    const ehloRes = await session.sendCommand("EHLO logicaclass.com", [250]);

    if (!smtp.secure && /STARTTLS/i.test(ehloRes.message)) {
      await session.sendCommand("STARTTLS", [220]);
      await session.upgradeToTls(smtp.host);
      await session.sendCommand("EHLO logicaclass.com", [250]);
    }

    // AUTH LOGIN
    await session.sendCommand("AUTH LOGIN", [334]);
    await session.sendCommand(
      Buffer.from(smtp.user, "utf8").toString("base64"),
      [334]
    );
    await session.sendCommand(
      Buffer.from(smtp.pass, "utf8").toString("base64"),
      [235]
    );

    await session.sendCommand(`MAIL FROM:<${mail.fromEmail}>`, [250]);
    await session.sendCommand(`RCPT TO:<${mail.toEmail}>`, [250, 251]);
    await session.sendCommand("DATA", [354]);

    const mime = buildMimeMessage(mail);
    await session.sendRawData(mime);
    await session.sendCommand("QUIT", [221, 250]).catch(() => {});
  } finally {
    session.close();
  }
}

async function sendViaResend(
  apiKey: string,
  mail: {
    fromName: string;
    fromEmail: string;
    toEmail: string;
    subject: string;
    text: string;
    html: string;
  }
): Promise<void> {
  const fromField = mail.fromName
    ? `${mail.fromName.replace(/[<>"]/g, "")} <${mail.fromEmail}>`
    : mail.fromEmail;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: fromField,
      to: [mail.toEmail],
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    throw new Error(
      `Resend 이메일 발송 실패 (HTTP ${res.status}): ${errBody.slice(0, 240)}`
    );
  }
}

async function dispatchEmail(
  transport: ResolvedEmailTransport,
  mail: {
    toEmail: string;
    subject: string;
    text: string;
    html: string;
  }
): Promise<void> {
  const fullMail = {
    fromName: transport.fromName,
    fromEmail: transport.fromEmail,
    ...mail,
  };
  if (transport.mode === "RESEND" && transport.resendApiKey) {
    await sendViaResend(transport.resendApiKey, fullMail);
    return;
  }
  if (transport.mode === "SMTP" && transport.smtp) {
    await sendViaSmtp(transport.smtp, fullMail);
    return;
  }
  throw new Error("유효한 이메일 발송 설정(SMTP 또는 Resend)이 없습니다.");
}

/* ========================================================================= */
/* 수신자 실제 이메일 조회 & 워크플로우 승인/반려 HTML 메일 빌더                */
/* ========================================================================= */

function escapeHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatKstDateTime(iso?: string | null): string {
  if (!iso) return "-";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  const kst = new Date(dt.getTime() + 9 * 3600 * 1000);
  const y = kst.getUTCFullYear();
  const m = String(kst.getUTCMonth() + 1).padStart(2, "0");
  const d = String(kst.getUTCDate()).padStart(2, "0");
  const hh = String(kst.getUTCHours()).padStart(2, "0");
  const mm = String(kst.getUTCMinutes()).padStart(2, "0");
  return `${y}.${m}.${d} ${hh}:${mm}`;
}

export async function resolveMemberRealEmail(
  supabaseAdmin: SupabaseClient,
  memberId: string
): Promise<{ email: string; name: string }> {
  const uid = String(memberId || "").trim();
  if (!uid) return { email: "", name: "" };

  const [{ data: inst }, { data: prof }] = await Promise.all([
    supabaseAdmin
      .from("instructor")
      .select("name, email")
      .eq("instructor_id", uid)
      .maybeSingle(),
    supabaseAdmin
      .from("hq_member_profile")
      .select("profile_extra")
      .eq("instructor_id", uid)
      .maybeSingle(),
  ]);

  const name = String(inst?.name || "").trim();
  const fromInst = cleanEmailAddr(inst?.email);
  if (fromInst) return { email: fromInst, name };

  const extra =
    prof?.profile_extra && typeof prof.profile_extra === "object"
      ? (prof.profile_extra as Record<string, any>)
      : null;
  const fromPersonal = cleanEmailAddr(extra?.personal_email);
  if (fromPersonal) return { email: fromPersonal, name };

  try {
    const { data: authLookup } =
      await supabaseAdmin.auth.admin.getUserById(uid);
    const fromAuth = cleanEmailAddr(authLookup?.user?.email);
    if (fromAuth) return { email: fromAuth, name };
  } catch {
    // ignore
  }

  return { email: "", name };
}

export interface WorkflowEmailStepSummary {
  step_order: number;
  approver_name: string;
  approver_title?: string | null;
  status: string;
  comment?: string | null;
  acted_at?: string | null;
}

export interface SendWorkflowResultEmailParams {
  outcome: "APPROVED" | "REJECTED";
  doc: Record<string, any>;
  steps?: WorkflowEmailStepSummary[];
  docMeta?: HqWorkflowDocMeta | null;
  actorName: string;
  actorTitle?: string;
  comment?: string | null;
  ccRecipientIds?: string[];
  tenantId?: string | null;
}

function buildWorkflowEmailContent(params: {
  companyName: string;
  recipientKind: "DRAFTER" | "CC";
  outcome: "APPROVED" | "REJECTED";
  doc: Record<string, any>;
  steps: WorkflowEmailStepSummary[];
  docMeta?: HqWorkflowDocMeta | null;
  actorName: string;
  actorTitle?: string;
  comment?: string | null;
  portalUrl: string;
}): { subject: string; text: string; html: string } {
  const {
    companyName,
    recipientKind,
    outcome,
    doc,
    steps,
    docMeta,
    actorName,
    actorTitle,
    comment,
    portalUrl,
  } = params;

  const isApproved = outcome === "APPROVED";
  const docNo = String(doc.doc_no || "-");
  const docTitle = String(doc.title || "제목 없음");
  const docTypeKey = String(doc.doc_type || "GENERAL") as HqApprovalDocType;
  const formLabel =
    docMeta?.form_title?.trim() ||
    APPROVAL_DOC_META[docTypeKey]?.label ||
    "품의 · 결재 문서";
  const drafterLabel = `${doc.drafter_name || "-"}${
    doc.drafter_dept ? ` (${doc.drafter_dept})` : ""
  }`;
  const actorLabel = `${actorName}${actorTitle ? ` ${actorTitle}` : ""}`.trim();
  const actedAtText = formatKstDateTime(
    doc.completed_at || doc.updated_at || new Date().toISOString()
  );
  const submittedAtText = formatKstDateTime(doc.submitted_at);

  const subjectPrefix =
    recipientKind === "CC"
      ? `[${companyName}] [참조 완료]`
      : isApproved
        ? `[${companyName}] [결재 승인]`
        : `[${companyName}] [결재 반려]`;
  const subject = `${subjectPrefix} ${docTitle} (${docNo})`;

  const badgeBg =
    recipientKind === "CC"
      ? "#eff6ff"
      : isApproved
        ? "#ecfdf5"
        : "#fff1f2";
  const badgeColor =
    recipientKind === "CC"
      ? "#1d4ed8"
      : isApproved
        ? "#047857"
        : "#be123c";
  const badgeBorder =
    recipientKind === "CC"
      ? "#bfdbfe"
      : isApproved
        ? "#a7f3d0"
        : "#fecdd3";
  const badgeText =
    recipientKind === "CC"
      ? "📌 참조 문서 최종 승인 완료"
      : isApproved
        ? "✅ 결재 최종 승인 완료"
        : "↩️ 결재 문서 반려";

  const headline =
    recipientKind === "CC"
      ? `${doc.drafter_name || "구성원"} 님이 상신한 참조 문서가 최종 승인되었습니다.`
      : isApproved
        ? `상신하신 「${docTitle}」 문서가 최종 승인 완료되었습니다.`
        : `상신하신 「${docTitle}」 문서가 반려되었습니다.`;

  const summaryRows: Array<{ label: string; value: string }> = [
    { label: "문서 번호", value: docNo },
    { label: "문서 양식", value: formLabel },
    { label: "문서 제목", value: docTitle },
    { label: "기안자", value: drafterLabel },
    { label: "상신 일시", value: submittedAtText },
    {
      label: isApproved ? "최종 승인자" : "반려 처리자",
      value: `${actorLabel} (${actedAtText})`,
    },
  ];

  if (Number(doc.amount) > 0) {
    summaryRows.push({
      label: "신청 금액",
      value: `${Number(doc.amount).toLocaleString("ko-KR")}원${
        doc.payment_method ? ` · ${doc.payment_method}` : ""
      }`,
    });
  }

  if (doc.doc_type === "LEAVE" && (doc.effective_date || doc.leave_type)) {
    const period =
      doc.end_date && doc.end_date !== doc.effective_date
        ? `${doc.effective_date} ~ ${doc.end_date}`
        : String(doc.effective_date || "-");
    summaryRows.push({
      label: "휴가 일정",
      value: `${doc.leave_type || "휴가"} · ${period}${
        Number(doc.leave_days) > 0 ? ` (${doc.leave_days}일)` : ""
      }`,
    });
  } else if (doc.effective_date) {
    const period =
      doc.end_date && doc.end_date !== doc.effective_date
        ? `${doc.effective_date} ~ ${doc.end_date}`
        : String(doc.effective_date);
    summaryRows.push({ label: "적용 일자", value: period });
  }

  // 커스텀 양식 필드 요약 (최대 6개)
  if (docMeta?.field_values && typeof docMeta.field_values === "object") {
    const labelsMap = docMeta.field_labels || {};
    const entries = Object.entries(docMeta.field_values)
      .filter(([, v]) => String(v ?? "").trim().length > 0)
      .slice(0, 6);
    for (const [k, v] of entries) {
      const lbl = String(labelsMap[k] || "").trim();
      if (lbl) {
        summaryRows.push({ label: lbl, value: String(v).trim() });
      }
    }
  }

  const cleanComment = String(comment || "").trim();
  const contentPreview = String(doc.content || "").trim().slice(0, 500);

  const stepStatusLabel = (st: string) => {
    switch (st) {
      case "APPROVED":
        return { text: "승인", color: "#047857", bg: "#ecfdf5" };
      case "REJECTED":
        return { text: "반려", color: "#be123c", bg: "#fff1f2" };
      case "SKIPPED":
        return { text: "취소/건너뜀", color: "#64748b", bg: "#f1f5f9" };
      default:
        return { text: st, color: "#475569", bg: "#f8fafc" };
    }
  };

  const rowsHtml = summaryRows
    .map(
      (r) => `
      <tr>
        <td style="padding:10px 12px;width:120px;font-size:13px;font-weight:700;color:#64748b;background:#f8fafc;border-bottom:1px solid #e2e8f0;vertical-align:top;">${escapeHtml(
          r.label
        )}</td>
        <td style="padding:10px 14px;font-size:13px;font-weight:600;color:#0f172a;background:#ffffff;border-bottom:1px solid #e2e8f0;">${escapeHtml(
          r.value
        )}</td>
      </tr>`
    )
    .join("");

  const stepsHtml =
    steps.length > 0
      ? `
      <div style="margin-top:22px;">
        <div style="font-size:13px;font-weight:800;color:#0f172a;margin-bottom:8px;">결재선 진행 내역</div>
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
          <thead>
            <tr style="background:#f8fafc;">
              <th align="left" style="padding:8px 10px;font-size:12px;color:#64748b;border-bottom:1px solid #e2e8f0;">단계</th>
              <th align="left" style="padding:8px 10px;font-size:12px;color:#64748b;border-bottom:1px solid #e2e8f0;">승인자</th>
              <th align="left" style="padding:8px 10px;font-size:12px;color:#64748b;border-bottom:1px solid #e2e8f0;">결과</th>
              <th align="left" style="padding:8px 10px;font-size:12px;color:#64748b;border-bottom:1px solid #e2e8f0;">처리 일시 · 의견</th>
            </tr>
          </thead>
          <tbody>
            ${steps
              .map((s) => {
                const st = stepStatusLabel(s.status);
                const who = `${s.approver_name || "-"}${
                  s.approver_title ? ` (${s.approver_title})` : ""
                }`;
                const sub = [
                  s.acted_at ? formatKstDateTime(s.acted_at) : "",
                  s.comment ? String(s.comment).trim() : "",
                ]
                  .filter(Boolean)
                  .join(" · ");
                return `
                <tr>
                  <td style="padding:8px 10px;font-size:12px;color:#475569;border-bottom:1px solid #f1f5f9;">${Number(
                    s.step_order
                  )}단계</td>
                  <td style="padding:8px 10px;font-size:12px;font-weight:700;color:#1e293b;border-bottom:1px solid #f1f5f9;">${escapeHtml(
                    who
                  )}</td>
                  <td style="padding:8px 10px;font-size:12px;border-bottom:1px solid #f1f5f9;">
                    <span style="display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:800;color:${
                      st.color
                    };background:${st.bg};">${escapeHtml(st.text)}</span>
                  </td>
                  <td style="padding:8px 10px;font-size:12px;color:#475569;border-bottom:1px solid #f1f5f9;">${escapeHtml(
                    sub || "-"
                  )}</td>
                </tr>`;
              })
              .join("")}
          </tbody>
        </table>
      </div>`
      : "";

  const commentBoxHtml = cleanComment
    ? `
      <div style="margin-top:18px;padding:14px 16px;border-radius:12px;background:${
        isApproved ? "#f8fafc" : "#fff1f2"
      };border:1px solid ${isApproved ? "#cbd5e1" : "#fecdd3"};">
        <div style="font-size:12px;font-weight:800;color:${
          isApproved ? "#334155" : "#be123c"
        };margin-bottom:4px;">${
          isApproved ? "승인자 의견" : "반려 사유"
        }</div>
        <div style="font-size:13px;line-height:1.6;color:#0f172a;white-space:pre-wrap;">${escapeHtml(
          cleanComment
        )}</div>
      </div>`
    : "";

  const contentBoxHtml = contentPreview
    ? `
      <div style="margin-top:18px;padding:14px 16px;border-radius:12px;background:#f8fafc;border:1px solid #e2e8f0;">
        <div style="font-size:12px;font-weight:800;color:#475569;margin-bottom:4px;">문서 본문 요약</div>
        <div style="font-size:13px;line-height:1.6;color:#334155;white-space:pre-wrap;">${escapeHtml(
          contentPreview
        )}${String(doc.content || "").trim().length > 500 ? "..." : ""}</div>
      </div>`
    : "";

  const html = `<!DOCTYPE html>
<html lang="ko">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:24px 12px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Malgun Gothic',sans-serif;">
  <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:18px;border:1px solid #e2e8f0;overflow:hidden;box-shadow:0 4px 16px rgba(15,23,42,0.05);">
    <div style="height:6px;background:${
      isApproved ? "#059669" : "#e11d48"
    };"></div>
    <div style="padding:28px 28px 24px;">
      <div style="display:inline-block;padding:5px 12px;border-radius:999px;background:${badgeBg};border:1px solid ${badgeBorder};color:${badgeColor};font-size:12px;font-weight:800;margin-bottom:14px;">
        ${escapeHtml(badgeText)}
      </div>
      <h1 style="margin:0 0 8px;font-size:19px;line-height:1.4;font-weight:800;color:#0f172a;">
        ${escapeHtml(headline)}
      </h1>
      <p style="margin:0 0 20px;font-size:13px;color:#64748b;">
        ${escapeHtml(companyName)} 전자결재 · 워크플로우 알림 메일입니다.
      </p>

      <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>

      ${commentBoxHtml}
      ${contentBoxHtml}
      ${stepsHtml}

      <div style="margin-top:26px;text-align:center;">
        <a href="${escapeHtml(
          portalUrl
        )}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:12px 24px;border-radius:12px;background:#0f172a;color:#ffffff;text-decoration:none;font-size:13px;font-weight:800;">
          워크플로우 문서 바로가기 →
        </a>
      </div>
    </div>
    <div style="padding:16px 28px;background:#f8fafc;border-top:1px solid #e2e8f0;font-size:11px;color:#94a3b8;line-height:1.5;">
      본 메일은 ${escapeHtml(
        companyName
      )} 그룹웨어에서 발송된 발신 전용 결과 통보 메일입니다.
    </div>
  </div>
</body>
</html>`;

  const textLines = [
    `[${badgeText}]`,
    headline,
    "",
    ...summaryRows.map((r) => `- ${r.label}: ${r.value}`),
    ...(cleanComment
      ? ["", `[${isApproved ? "승인자 의견" : "반려 사유"}]`, cleanComment]
      : []),
    "",
    `워크플로우 바로가기: ${portalUrl}`,
  ];

  return {
    subject,
    text: textLines.join("\n"),
    html,
  };
}

async function resolveWorkspacePortalApprovalUrl(
  supabaseAdmin: SupabaseClient,
  tenantId: string,
  approvalId: string
): Promise<{ portalUrl: string; isExternalHq: boolean; tenantName: string }> {
  let isExternalHq = !isPrimaryHqTenant(tenantId);
  let customDomain: string | null = null;
  let companyCode: string | null = null;
  let tenantName = "(주)천종현수학연구소";

  try {
    const { data: tRow } = await supabaseAdmin
      .from("academy_tenant")
      .select("*")
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (tRow) {
      const norm = normalizeTenantRow(tRow as RawTenantRow);
      isExternalHq = norm.isExternalHq;
      customDomain = norm.customDomain;
      companyCode = norm.companyCode;
      if (norm.name) tenantName = norm.name;
    }
  } catch {
    // ignore
  }

  let baseUrl = (
    process.env.NEXT_PUBLIC_HQ_BASE_URL || "https://hq.logicaclass.com"
  ).replace(/\/+$/, "");

  if (customDomain) {
    baseUrl = `https://${customDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;
  }

  const qs = new URLSearchParams();
  if (approvalId) qs.set("doc", approvalId);
  if (isExternalHq && !customDomain && companyCode) {
    qs.set("company", companyCode);
  }
  const queryStr = qs.toString();
  return {
    portalUrl: `${baseUrl}/approvals${queryStr ? `?${queryStr}` : ""}`,
    isExternalHq,
    tenantName,
  };
}

/**
 * 워크플로우(품의서·지출결의서·구매품의·휴가신청 등) 최종 승인 또는 반려 시
 * 기안자(및 설정 시 참조자)의 실제 이메일 주소로 결과 통보 메일을 발송합니다.
 * - 메일 서버 미설정·일시 장애가 결재 DB 트랜잭션을 절대 롤백시키지 않도록 내부 예외를 안전하게 격리합니다.
 */
export async function sendWorkflowResultEmail(
  supabaseAdmin: SupabaseClient,
  params: SendWorkflowResultEmailParams
): Promise<{ sentCount: number; skippedReason?: string }> {
  try {
    const effectiveTid =
      String(
        params.tenantId ||
          params.doc?.tenant_id ||
          getActiveHqWorkspaceTenantId() ||
          PRIMARY_HQ_TENANT_ID
      ).trim() || PRIMARY_HQ_TENANT_ID;

    const { portalUrl, isExternalHq, tenantName } =
      await resolveWorkspacePortalApprovalUrl(
        supabaseAdmin,
        effectiveTid,
        String(params.doc?.approval_id || "")
      );

    const { settings } = await readCompanySettingsServer(supabaseAdmin, {
      tenantId: effectiveTid,
      isExternalHq,
    });

    const emailCfg: HqEmailIntegrationConfig = {
      ...DEFAULT_EMAIL_INTEGRATION_CONFIG,
      ...(settings.extra_settings?.integration_settings?.email || {}),
    };

    if (!emailCfg.enabled) {
      return { sentCount: 0, skippedReason: "DISABLED" };
    }
    if (
      params.outcome === "APPROVED" &&
      !emailCfg.notify_approval_approved
    ) {
      return { sentCount: 0, skippedReason: "APPROVED_NOTIFY_OFF" };
    }
    if (
      params.outcome === "REJECTED" &&
      !emailCfg.notify_approval_rejected
    ) {
      return { sentCount: 0, skippedReason: "REJECTED_NOTIFY_OFF" };
    }

    const companyName =
      settings.company_name?.trim() || tenantName || "HQ 워크스페이스";
    const transport = resolveEmailTransport(emailCfg, companyName, isExternalHq);
    if (!transport) {
      return { sentCount: 0, skippedReason: "NO_TRANSPORT_CONFIGURED" };
    }

    let stepSummaries = params.steps || [];
    if (stepSummaries.length === 0 && params.doc?.approval_id) {
      const { data: dbSteps } = await supabaseAdmin
        .from("hq_approval_step")
        .select(
          "step_order, approver_name, approver_title, status, comment, acted_at"
        )
        .eq("approval_id", String(params.doc.approval_id))
        .order("step_order", { ascending: true });
      stepSummaries = (dbSteps || []) as WorkflowEmailStepSummary[];
    }

    let resolvedMeta = params.docMeta || null;
    if (!resolvedMeta && params.doc?.approval_id) {
      try {
        const { readWorkflowMetaPayload } = await import(
          "./workflowStorageServer"
        );
        const metaStore = await readWorkflowMetaPayload(supabaseAdmin);
        resolvedMeta =
          metaStore.docMetaById?.[String(params.doc.approval_id)] || null;
      } catch {
        resolvedMeta = null;
      }
    }

    let sentCount = 0;
    const sentEmails = new Set<string>();

    // 1) 기안자 본인에게 승인/반려 결과 메일 발송
    const drafterId = String(params.doc?.drafter_id || "").trim();
    if (drafterId) {
      const drafterTarget = await resolveMemberRealEmail(
        supabaseAdmin,
        drafterId
      );
      if (drafterTarget.email) {
        const content = buildWorkflowEmailContent({
          companyName,
          recipientKind: "DRAFTER",
          outcome: params.outcome,
          doc: params.doc,
          steps: stepSummaries,
          docMeta: resolvedMeta,
          actorName: params.actorName,
          actorTitle: params.actorTitle,
          comment: params.comment,
          portalUrl,
        });
        await dispatchEmail(transport, {
          toEmail: drafterTarget.email,
          ...content,
        });
        sentEmails.add(drafterTarget.email.toLowerCase());
        sentCount += 1;
      }
    }

    // 2) 최종 승인 시 참조자 이메일 알림 옵션이 켜져 있으면 참조자에게도 발송
    if (
      params.outcome === "APPROVED" &&
      emailCfg.notify_approval_cc &&
      Array.isArray(params.ccRecipientIds) &&
      params.ccRecipientIds.length > 0
    ) {
      const ccContent = buildWorkflowEmailContent({
        companyName,
        recipientKind: "CC",
        outcome: "APPROVED",
        doc: params.doc,
        steps: stepSummaries,
        docMeta: resolvedMeta,
        actorName: params.actorName,
        actorTitle: params.actorTitle,
        comment: params.comment,
        portalUrl,
      });

      for (const ccUid of params.ccRecipientIds) {
        if (!ccUid || ccUid === drafterId) continue;
        const ccTarget = await resolveMemberRealEmail(supabaseAdmin, ccUid);
        if (
          !ccTarget.email ||
          sentEmails.has(ccTarget.email.toLowerCase())
        ) {
          continue;
        }
        try {
          await dispatchEmail(transport, {
            toEmail: ccTarget.email,
            ...ccContent,
          });
          sentEmails.add(ccTarget.email.toLowerCase());
          sentCount += 1;
        } catch (ccErr) {
          console.warn("참조자 결과 메일 발송 실패:", ccErr);
        }
      }
    }

    return { sentCount };
  } catch (err) {
    console.warn("워크플로우 결과 이메일 발송 중 경고(결재 처리는 정상 유지됨):", err);
    return { sentCount: 0, skippedReason: "SEND_ERROR" };
  }
}

/** [환경 설정 > 연결 설정]에서 이메일 발송 연결을 즉시 검증하는 테스트 발송 함수 */
export async function sendTestHqEmail(params: {
  draftConfig: HqEmailIntegrationConfig;
  toEmail: string;
  companyName: string;
  actorName: string;
  isExternalHq: boolean;
}): Promise<{ senderEmail: string; mode: "SMTP" | "RESEND" }> {
  const cleanTo = cleanEmailAddr(params.toEmail);
  if (!cleanTo) {
    throw new Error(
      "테스트 메일을 수신할 실제 이메일 주소(가상 메일 제외)를 입력해 주세요."
    );
  }

  const transport = resolveEmailTransport(
    params.draftConfig,
    params.companyName,
    params.isExternalHq
  );
  if (!transport) {
    throw new Error(
      params.draftConfig.provider === "ENV_AUTO"
        ? "서버 환경변수(SMTP_HOST / SMTP_USER / SMTP_PASS 또는 RESEND_API_KEY)가 설정되어 있지 않습니다. [SMTP 직접 설정] 또는 [Resend API] 방식을 선택해 발신 정보를 입력해 주세요."
        : "발신 이메일 주소 및 인증 정보(SMTP 호스트·계정·비밀번호 또는 Resend API 키)를 모두 입력해 주세요."
    );
  }

  const nowText = formatKstDateTime(new Date().toISOString());
  const subject = `[${params.companyName}] 워크플로우 이메일 결과 통보 연동 테스트`;
  const text = `${params.companyName} 그룹웨어 이메일 연동 테스트입니다.\n실행자: ${params.actorName}\n발송 시각: ${nowText}\n이제 품의서·지출결의서 등 워크플로우 문서가 승인 또는 반려될 때 구성원의 이메일로 결과가 자동 발송됩니다.`;
  const html = `<!DOCTYPE html>
<html lang="ko">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:24px 12px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Malgun Gothic',sans-serif;">
  <div style="max-width:540px;margin:0 auto;background:#ffffff;border-radius:16px;border:1px solid #e2e8f0;padding:28px;">
    <div style="display:inline-block;padding:4px 10px;border-radius:999px;background:#ecfdf5;color:#047857;font-size:12px;font-weight:800;margin-bottom:12px;">
      ✅ 이메일 발송 연동 확인 완료
    </div>
    <h2 style="margin:0 0 10px;font-size:18px;color:#0f172a;">
      ${escapeHtml(params.companyName)} 워크플로우 결과 메일 테스트
    </h2>
    <p style="margin:0 0 16px;font-size:13px;line-height:1.6;color:#475569;">
      품의서·지출결의서·휴가신청서 등 본부 워크플로우 문서가 <b>최종 승인</b>되거나 <b>반려</b>될 때 구성원의 가입 이메일로 결과 통보 메일이 정상 발송됩니다.
    </p>
    <div style="padding:12px 14px;border-radius:10px;background:#f8fafc;border:1px solid #e2e8f0;font-size:12px;color:#334155;line-height:1.7;">
      • 발송 채널: <b>${transport.mode}</b> (${escapeHtml(transport.fromEmail)})<br/>
      • 테스트 실행자: <b>${escapeHtml(params.actorName)}</b><br/>
      • 발송 일시: ${escapeHtml(nowText)}
    </div>
  </div>
</body>
</html>`;

  await dispatchEmail(transport, {
    toEmail: cleanTo,
    subject,
    text,
    html,
  });

  return { senderEmail: transport.fromEmail, mode: transport.mode };
}
