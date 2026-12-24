// src/lib/hq/chatMessageHelper.ts
import { useEffect, useRef, type RefObject } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  hqFetch,
  hqFireAndForgetKeepalive,
  resolveStoragePublicUrl,
} from "@/lib/hq/clientApi";
import {
  isHqAndroidApk,
  isHqAppActivelyVisible,
} from "@/lib/hq/hqAndroidBridge";
import { supabase } from "@/lib/supabase";

export const ROOM_PINS_STORAGE_KEY = "hq_chat_room_pins_v1";

let inflightSessionCheck: Promise<boolean> | null = null;
let noSessionCooldownUntil = 0;

/**
 * 브라우저 Supabase 클라이언트가 유효한 authenticated JWT를 보유 중인지 검사합니다.
 * - 세션이 없거나 만료된 상태에서 anon 권한으로 internal_chat_* 테이블을 직접 조회해
 *   PostgREST 42501(permission denied for table internal_chat_member) 에러가 발생하는 것을 원천 차단합니다.
 */
export async function hasValidSupabaseUserSession(): Promise<boolean> {
  if (typeof window === "undefined") return false;
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const nowSec = Math.floor(Date.now() / 1000);
    // @supabase/auth-js 내부 EXPIRY_MARGIN_MS(90초)보다 넉넉히 95초 여유를 두어,
    // 직후 실행되는 PostgREST 호출 시점에 토큰 자동 갱신 경합으로 anon 폴백이 발생하지 않도록 선제 갱신합니다.
    if (
      session?.access_token &&
      session.user?.id &&
      (!session.expires_at || session.expires_at > nowSec + 95)
    ) {
      noSessionCooldownUntil = 0;
      return true;
    }

    if (Date.now() < noSessionCooldownUntil) {
      return false;
    }

    if (!inflightSessionCheck) {
      inflightSessionCheck = (async () => {
        try {
          const { data: refreshed } = await supabase.auth.refreshSession();
          if (refreshed?.session?.access_token && refreshed.session.user?.id) {
            noSessionCooldownUntil = 0;
            return true;
          }
        } catch {
          // ignore refresh failure
        }
        noSessionCooldownUntil = Date.now() + 8_000;
        return false;
      })().finally(() => {
        inflightSessionCheck = null;
      });
    }
    return await inflightSessionCheck;
  } catch {
    return false;
  }
}

export interface ChatReplyMeta {
  id: string;
  sender: string;
  text: string;
}

export interface ChatAttachmentMeta {
  kind: "image" | "file";
  url: string;
  name: string;
  size?: number;
}

export interface ChatMeetingInviteMeta {
  meetingId: string;
  title: string;
  startAt?: string | null;
  endAt?: string | null;
  locationOrUrl?: string;
  agenda?: string;
  organizerName: string;
  organizerDept?: string;
  isRescheduled?: boolean;
}

export interface ParsedChatMessage {
  reply: ChatReplyMeta | null;
  attachment: ChatAttachmentMeta | null;
  meetingInvite: ChatMeetingInviteMeta | null;
  text: string;
  isSystem?: boolean;
}

export function isSystemChatMessage(rawContent?: string | null): boolean {
  return String(rawContent || "").startsWith("[SYSTEM]");
}

export function extractSystemChatText(rawContent?: string | null): string {
  const raw = String(rawContent || "");
  if (!raw.startsWith("[SYSTEM]")) return raw;
  return raw.slice(8).trim();
}

/**
 * 현재 열려 있는 대화방 탭/화면이 사용자에게 노출(visible)되어 즉시 읽음 처리가 가능한 상태인지 판별.
 * - 최소화·백그라운드 탭(visibilityState !== 'visible') 및 안드로이드 백그라운드에서는 false
 * - 데스크톱과 모바일 두 화면을 동시에 열어 둔 경우에도 탭이 화면에 표시 중이면
 *   document.hasFocus() 여부에 관계없이 즉시 읽음(last_read_at)을 갱신해 상대방 미열람 수를 실시간 차감
 */
export function isChatRoomVisibleOnScreen(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  if (document.visibilityState !== "visible" || document.hidden) {
    return false;
  }
  const w = window as unknown as { _hqNativeAppActive?: boolean };
  if (isHqAndroidApk()) {
    return w._hqNativeAppActive !== false;
  }
  return true;
}

/**
 * PC·모바일 기기 시계가 Supabase 서버 시계보다 수 초 뒤처져 있더라도
 * 방금 수신·전송한 메시지의 created_at 이후 시각으로 last_read_at 을 보장합니다.
 */
export function computeSafeReadIso(
  referenceTimestamps?: Array<string | null | undefined>
): string {
  let maxMs = Date.now();
  if (referenceTimestamps) {
    for (const ts of referenceTimestamps) {
      if (!ts) continue;
      const t = new Date(ts).getTime();
      if (Number.isFinite(t) && t >= maxMs) {
        maxMs = t + 1;
      }
    }
  }
  return new Date(maxMs).toISOString();
}

/**
 * 1:1(DIRECT) 대화방에서 새 일반 메시지를 수신했을 때만 숨김 상태(is_active=false)를 다시 활성화합니다.
 * 단체방(GROUP)에서 이미 나간 사용자는 절대 자동으로 재유입되지 않도록 보호합니다.
 */
export async function reactivateDirectRoomIfNeeded(
  roomId: string,
  instId: string,
  rawContent?: string | null
): Promise<void> {
  if (!roomId || !instId || isSystemChatMessage(rawContent)) return;
  try {
    if (await hasValidSupabaseUserSession()) {
      const { data: roomRow, error: rErr } = await supabase
        .from("internal_chat_room")
        .select("room_type")
        .eq("room_id", roomId)
        .maybeSingle();
      if (!rErr) {
        if (String(roomRow?.room_type || "").toUpperCase() === "DIRECT") {
          await supabase
            .from("internal_chat_member")
            .update({ is_active: true })
            .eq("room_id", roomId)
            .eq("instructor_id", instId);
        }
        return;
      }
    }
    await hqFetch("/api/hq/messenger", {
      method: "POST",
      body: { action: "REACTIVATE_DIRECT_IF_NEEDED", room_id: roomId },
    }).catch(() => {});
  } catch {
    // ignore
  }
}

export function resolveMessageSenderMeta(params: {
  senderId: string;
  roomMembers: Array<{
    instructor_id: string;
    instructor?: any;
  }>;
  allInstructors?: Array<{
    instructor_id: string;
    name?: string;
    position?: string;
    chat_position?: string;
    profile_image_url?: string | null;
  }>;
  hqMembers?: Array<{
    instructor_id: string;
    name?: string;
    job_title?: string;
    profile_image_url?: string | null;
  }>;
}): {
  name: string;
  position: string;
  chat_position: string;
  profile_image_url: string | null;
} {
  const sid = String(params.senderId || "");
  const rmRaw = params.roomMembers.find(
    (m) => String(m.instructor_id) === sid
  )?.instructor;
  const rmInst = Array.isArray(rmRaw) ? rmRaw[0] : rmRaw;
  const dirInst = params.allInstructors?.find(
    (i) => String(i.instructor_id) === sid
  );
  const hqMem = params.hqMembers?.find(
    (h) => String(h.instructor_id) === sid
  );

  const name =
    String(rmInst?.name || hqMem?.name || dirInst?.name || "").trim() ||
    "구성원";
  const position = String(
    rmInst?.chat_position ||
      rmInst?.position ||
      dirInst?.chat_position ||
      dirInst?.position ||
      hqMem?.job_title ||
      ""
  ).trim();
  const rawAvatar =
    rmInst?.profile_image_url ||
    rmInst?.profile_image ||
    hqMem?.profile_image_url ||
    dirInst?.profile_image_url ||
    null;
  const profile_image_url = resolveStoragePublicUrl(rawAvatar);

  return { name, position, chat_position: position, profile_image_url };
}

const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "svg",
  "avif",
]);

export function isImageFile(fileName: string, mimeType?: string): boolean {
  if (mimeType && mimeType.toLowerCase().startsWith("image/")) {
    return true;
  }
  const ext = (fileName.split(".").pop() || "").toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

export function formatChatFileSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function getFileExtensionEmoji(fileName: string): string {
  const ext = (fileName.split(".").pop() || "").toLowerCase();
  if (["pdf"].includes(ext)) return "📕";
  if (["doc", "docx", "hwp", "hwpx", "txt", "rtf", "md"].includes(ext)) {
    return "📄";
  }
  if (["xls", "xlsx", "csv"].includes(ext)) return "📊";
  if (["ppt", "pptx", "key"].includes(ext)) return "📑";
  if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) return "🗜️";
  if (["mp3", "wav", "m4a", "aac"].includes(ext)) return "🎵";
  if (["mp4", "mov", "webm", "avi"].includes(ext)) return "🎬";
  return "📎";
}

function encodeAttachmentLine(att: ChatAttachmentMeta): string {
  const prefix = att.kind === "image" ? "[IMAGE]" : "[FILE]";
  const baseUrl = att.url.split("#")[0];
  const params: string[] = [];
  if (att.name) {
    params.push(`name=${encodeURIComponent(att.name)}`);
  }
  if (att.size && att.size > 0) {
    params.push(`size=${Math.round(att.size)}`);
  }
  const suffix = params.length > 0 ? `#${params.join("&")}` : "";
  return `${prefix}${baseUrl}${suffix}`;
}

function parseAttachmentLine(line: string): ChatAttachmentMeta | null {
  const isImg = line.startsWith("[IMAGE]");
  const isFile = line.startsWith("[FILE]");
  if (!isImg && !isFile) return null;

  const rawUrl = line.slice(isImg ? 7 : 6).trim();
  if (!rawUrl) return null;

  const hashIdx = rawUrl.indexOf("#");
  const cleanUrl = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const hashStr = hashIdx >= 0 ? rawUrl.slice(hashIdx + 1) : "";

  let name = "";
  let size: number | undefined = undefined;

  if (hashStr) {
    const parts = hashStr.split("&");
    for (const part of parts) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      const k = part.slice(0, eq);
      const v = part.slice(eq + 1);
      if (k === "name" && v) {
        try {
          name = decodeURIComponent(v);
        } catch {
          name = v;
        }
      } else if (k === "size" && v) {
        const n = Number(v);
        if (Number.isFinite(n) && n > 0) size = n;
      }
    }
  }

  if (!name) {
    try {
      const pathSeg = new URL(cleanUrl).pathname.split("/").pop() || "";
      name = decodeURIComponent(pathSeg) || (isImg ? "이미지" : "첨부파일");
    } catch {
      name = isImg ? "이미지" : "첨부파일";
    }
  }

  return {
    kind: isImg ? "image" : "file",
    url: cleanUrl,
    name,
    size,
  };
}

export function buildChatMessageContent(params: {
  text?: string;
  reply?: ChatReplyMeta | null;
  attachment?: ChatAttachmentMeta | null;
}): string {
  const chunks: string[] = [];

  if (params.reply && params.reply.id) {
    const safeReply: ChatReplyMeta = {
      id: String(params.reply.id),
      sender: String(params.reply.sender || "구성원").slice(0, 40),
      text: String(params.reply.text || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 100),
    };
    chunks.push(`[REPLY]${JSON.stringify(safeReply)}`);
  }

  if (params.attachment && params.attachment.url) {
    chunks.push(encodeAttachmentLine(params.attachment));
  }

  const cleanText = String(params.text || "").trim();
  if (cleanText) {
    chunks.push(cleanText);
  }

  return chunks.join("\n");
}

export function parseChatMessageContent(
  rawContent?: string | null
): ParsedChatMessage {
  const raw = String(rawContent || "");
  if (!raw) {
    return { reply: null, attachment: null, meetingInvite: null, text: "" };
  }
  if (raw.startsWith("[SYSTEM]")) {
    return {
      reply: null,
      attachment: null,
      meetingInvite: null,
      text: raw.slice(8).trim(),
      isSystem: true,
    };
  }

  let remaining = raw;
  let reply: ChatReplyMeta | null = null;

  if (remaining.startsWith("[REPLY]{")) {
    const nlIdx = remaining.indexOf("\n");
    const headerLine =
      nlIdx >= 0 ? remaining.slice(7, nlIdx) : remaining.slice(7);
    try {
      const parsed = JSON.parse(headerLine) as Partial<ChatReplyMeta>;
      if (parsed && typeof parsed === "object" && parsed.id) {
        reply = {
          id: String(parsed.id),
          sender: String(parsed.sender || "구성원"),
          text: String(parsed.text || ""),
        };
        remaining = nlIdx >= 0 ? remaining.slice(nlIdx + 1) : "";
      }
    } catch {
      // malformed reply header -> treat as plain text
    }
  }

  let meetingInvite: ChatMeetingInviteMeta | null = null;
  if (remaining.startsWith("[MEETING_INVITE]{")) {
    const nlIdx = remaining.indexOf("\n");
    const headerJson =
      nlIdx >= 0 ? remaining.slice(16, nlIdx) : remaining.slice(16);
    try {
      const parsed = JSON.parse(headerJson) as Partial<ChatMeetingInviteMeta>;
      if (parsed && typeof parsed === "object" && parsed.meetingId && parsed.title) {
        meetingInvite = {
          meetingId: String(parsed.meetingId),
          title: String(parsed.title),
          startAt: parsed.startAt ?? null,
          endAt: parsed.endAt ?? null,
          locationOrUrl: parsed.locationOrUrl ? String(parsed.locationOrUrl) : "",
          agenda: parsed.agenda ? String(parsed.agenda) : "",
          organizerName: String(parsed.organizerName || "본부"),
          organizerDept: parsed.organizerDept ? String(parsed.organizerDept) : "",
          isRescheduled: Boolean(parsed.isRescheduled),
        };
        remaining = nlIdx >= 0 ? remaining.slice(nlIdx + 1) : "";
      }
    } catch {
      // malformed header -> treat as plain text
    }
  }

  let attachment: ChatAttachmentMeta | null = null;
  if (remaining.startsWith("[IMAGE]") || remaining.startsWith("[FILE]")) {
    const nlIdx = remaining.indexOf("\n");
    const firstLine = nlIdx >= 0 ? remaining.slice(0, nlIdx) : remaining;
    const parsedAtt = parseAttachmentLine(firstLine);
    if (parsedAtt) {
      attachment = parsedAtt;
      remaining = nlIdx >= 0 ? remaining.slice(nlIdx + 1) : "";
    }
  }

  return {
    reply,
    attachment,
    meetingInvite,
    text: remaining,
  };
}

export function getChatMessagePreview(
  rawContent?: string | null,
  maxLen = 36
): string {
  if (!rawContent) return "";
  const parsed = parseChatMessageContent(rawContent);
  let summary = "";

  if (parsed.meetingInvite) {
    const prefix = parsed.meetingInvite.isRescheduled
      ? "📅 [일정 변경]"
      : "📅 [회의 초대]";
    summary = `${prefix} ${parsed.meetingInvite.title}`;
  } else if (parsed.attachment) {
    const label =
      parsed.attachment.kind === "image"
        ? "📷 사진"
        : `📎 ${parsed.attachment.name || "첨부파일"}`;
    summary = parsed.text ? `${label} · ${parsed.text}` : label;
  } else {
    summary = parsed.text;
  }

  summary = summary.replace(/\s+/g, " ").trim();
  if (!summary && parsed.reply) {
    summary = `↩ ${parsed.reply.sender}님에게 답장`;
  }
  if (maxLen > 0 && summary.length > maxLen) {
    return `${summary.slice(0, maxLen)}…`;
  }
  return summary;
}

export async function uploadChatAttachmentFile(
  file: File,
  uploaderId: string,
  customClient?: SupabaseClient
): Promise<ChatAttachmentMeta> {
  const client = customClient || supabase;
  const rawExt = (file.name.split(".").pop() || "bin").toLowerCase();
  const safeExt = rawExt.replace(/[^a-z0-9]/g, "") || "bin";
  const safeUploader = (uploaderId || "member").replace(/[^a-zA-Z0-9_-]/g, "_");
  const storagePath = `chat_images/${safeUploader}/chat_${Date.now()}_${Math.random()
    .toString(36)
    .slice(2, 8)}.${safeExt}`;

  const { error: uploadError } = await client.storage
    .from("system_images")
    .upload(storagePath, file, {
      upsert: true,
      contentType: file.type || undefined,
    });

  if (uploadError) {
    throw new Error(`파일 업로드 실패: ${uploadError.message}`);
  }

  const { data } = client.storage
    .from("system_images")
    .getPublicUrl(storagePath);
  return {
    kind: isImageFile(file.name, file.type) ? "image" : "file",
    url: data.publicUrl,
    name: file.name,
    size: file.size,
  };
}

export function scrollToChatMessageElement(messageId: string): void {
  if (typeof document === "undefined" || !messageId) return;
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("logica:chat-jump"));
  }
  const el = document.getElementById(`chat-msg-${messageId}`);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.add("ring-2", "ring-amber-400", "rounded-2xl");
  window.setTimeout(() => {
    el.classList.remove("ring-2", "ring-amber-400", "rounded-2xl");
  }, 1600);
}

export function buildAttachmentProxyUrl(
  rawUrl: string,
  fileName: string,
  mode: "download" | "inline" = "download"
): string {
  const cleanUrl = rawUrl.split("#")[0];
  const params = new URLSearchParams({
    url: cleanUrl,
    name: fileName || "첨부파일",
    mode,
  });
  return `/api/hq/messenger/download?${params.toString()}`;
}

export function buildSupabaseDirectDownloadUrl(
  rawUrl: string,
  fileName: string
): string {
  const cleanUrl = rawUrl.split("#")[0];
  try {
    const u = new URL(cleanUrl);
    u.searchParams.set("download", fileName || "attachment");
    return u.toString();
  } catch {
    return cleanUrl;
  }
}

/**
 * 데스크톱·모바일 웹·안드로이드 APK 전 환경에서 첨부파일 저장/다운로드 수행
 */
export async function triggerChatAttachmentDownload(
  rawUrl: string,
  fileName: string
): Promise<void> {
  if (typeof window === "undefined") return;
  const proxyUrl = buildAttachmentProxyUrl(rawUrl, fileName, "download");
  const directDownloadUrl = buildSupabaseDirectDownloadUrl(rawUrl, fileName);

  // 안드로이드 APK WebView 환경: 외부 브라우저/DownloadManager 다운로드 우선 + Web Share 파일 저장 폴백
  if (isHqAndroidApk()) {
    try {
      const a = document.createElement("a");
      a.href = directDownloadUrl;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      return;
    } catch {
      // fall through
    }
  }

  try {
    const res = await fetch(proxyUrl);
    if (!res.ok) throw new Error("download failed");
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = fileName || "첨부파일";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
  } catch {
    window.location.assign(proxyUrl);
  }
}

/**
 * 모바일/안드로이드 시스템 공유 시트('내 파일에 저장', '카카오톡', '드라이브' 등) 호출
 */
export async function shareChatAttachmentFile(
  rawUrl: string,
  fileName: string
): Promise<boolean> {
  if (typeof navigator === "undefined" || typeof navigator.share !== "function") {
    return false;
  }
  try {
    const proxyUrl = buildAttachmentProxyUrl(rawUrl, fileName, "download");
    const res = await fetch(proxyUrl);
    if (res.ok) {
      const blob = await res.blob();
      const fileObj = new File([blob], fileName || "첨부파일", {
        type: blob.type || "application/octet-stream",
      });
      if (
        typeof navigator.canShare === "function" &&
        navigator.canShare({ files: [fileObj] })
      ) {
        await navigator.share({
          title: fileName,
          files: [fileObj],
        });
        return true;
      }
    }
    await navigator.share({
      title: fileName,
      url: buildSupabaseDirectDownloadUrl(rawUrl, fileName),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 현재 사용자가 실제로 열어 보고 있는 활성 메신저 대화방을 서버에 동기화하여
 * 해당 대화방에서 오가는 메시지가 본인 기기에 중복 푸시 알림으로 울리지 않도록 제어
 */
/**
 * PostgREST 기본 1,000행 오름차순 잘림(오래된 1,000건만 반환되어 최신 메시지가 끊기는 현상)을 방지하기 위해
 * 최신순(DESC)으로 limit건을 가져온 뒤 시간 오름차순으로 정렬하여 반환
 */
export async function fetchLatestRoomMessages<
  T extends { message_id: string; created_at: string }
>(roomId: string, limit = 500): Promise<T[]> {
  if (await hasValidSupabaseUserSession()) {
    const { data, error } = await supabase
      .from("internal_chat_message")
      .select("*")
      .eq("room_id", roomId)
      .order("created_at", { ascending: false })
      .limit(limit);

    if (!error && data) {
      return ([...data] as T[]).reverse();
    }
    if (error && error.code !== "42501") {
      return [];
    }
  }

  try {
    const res = await hqFetch<{
      success: boolean;
      data?: { messages?: T[] };
    }>("/api/hq/messenger", {
      method: "POST",
      body: { action: "GET_ROOM_CONTEXT", room_id: roomId, limit },
    });
    return Array.isArray(res?.data?.messages) ? res.data!.messages! : [];
  } catch {
    return [];
  }
}

/**
 * 실시간 수신분과 재조회(catch-up) 메시지를 message_id 기준으로 중복 제거 후 시간순 병합
 */
export function mergeChatMessagesChronologically<
  T extends { message_id: string; created_at: string }
>(prev: T[], incomingList: T[]): T[] {
  if (!incomingList || incomingList.length === 0) return prev;
  const byId = new Map<string, T>();
  for (const item of prev) {
    if (item && item.message_id) {
      byId.set(String(item.message_id), item);
    }
  }
  for (const item of incomingList) {
    if (item && item.message_id) {
      byId.set(String(item.message_id), item);
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    const ta = new Date(a.created_at || 0).getTime();
    const tb = new Date(b.created_at || 0).getTime();
    if (ta !== tb) return ta - tb;
    return String(a.message_id).localeCompare(String(b.message_id));
  });
}

export function useSyncActiveChatRoomForPush(
  activeRoomId: string | null | undefined,
  isSurfaceOpen = true
): void {
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const isMobileRuntime =
      isHqAndroidApk() ||
      (typeof navigator !== "undefined" &&
        /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || ""));
    const deviceKind: "mobile" | "desktop" = isMobileRuntime
      ? "mobile"
      : "desktop";

    const effectiveRoomId =
      isSurfaceOpen && activeRoomId ? String(activeRoomId).trim() : "";

    const setWindowActiveRoom = (rId: string | null) => {
      if (typeof window !== "undefined") {
        (
          window as unknown as { __logicaActiveVisibleRoomId?: string | null }
        ).__logicaActiveVisibleRoomId = rId;
      }
    };

    const postActiveRoom = (roomIdToReport: string | null) => {
      setWindowActiveRoom(roomIdToReport);
      if (roomIdToReport === null) {
        // 화면 잠금·홈 버튼·앱 전환 시 비동기 getSession 대기 없이 이벤트 틱에서 즉시 keepalive 전송
        hqFireAndForgetKeepalive("/api/hq/push", {
          action: "SET_ACTIVE_CHAT_ROOM",
          room_id: null,
          device_kind: deviceKind,
        });
        return;
      }
      void hqFetch("/api/hq/push", {
        method: "POST",
        body: {
          action: "SET_ACTIVE_CHAT_ROOM",
          room_id: roomIdToReport,
          device_kind: deviceKind,
        },
      }).catch(() => {});
    };

    if (!effectiveRoomId) {
      postActiveRoom(null);
      return;
    }

    const reportActiveIfFocused = () => {
      if (isHqAppActivelyVisible()) {
        postActiveRoom(effectiveRoomId);
      } else {
        postActiveRoom(null);
      }
    };

    // Chrome/Edge에서 window blur 직후 1틱 동안 document.hasFocus()가 true로 남는
    // 레이스를 방지하기 위해 blur/pagehide 시에는 조건 없이 즉시 활성 방 해제!
    const onBlurOrLeave = () => {
      postActiveRoom(null);
    };

    const onVisibilityChange = () => {
      if (document.hidden || document.visibilityState !== "visible") {
        postActiveRoom(null);
      } else {
        reportActiveIfFocused();
      }
    };

    reportActiveIfFocused();

    const heartbeat = window.setInterval(() => {
      if (isHqAppActivelyVisible()) {
        postActiveRoom(effectiveRoomId);
      }
    }, 15_000);

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("hq:app-visibility-change", reportActiveIfFocused);
    window.addEventListener("focus", reportActiveIfFocused);
    window.addEventListener("blur", onBlurOrLeave);
    window.addEventListener("pageshow", reportActiveIfFocused);
    window.addEventListener("pagehide", onBlurOrLeave);

    return () => {
      window.clearInterval(heartbeat);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener(
        "hq:app-visibility-change",
        reportActiveIfFocused
      );
      window.removeEventListener("focus", reportActiveIfFocused);
      window.removeEventListener("blur", onBlurOrLeave);
      window.removeEventListener("pageshow", reportActiveIfFocused);
      window.removeEventListener("pagehide", onBlurOrLeave);
      postActiveRoom(null);
    };
  }, [activeRoomId, isSurfaceOpen]);
}

/**
 * 참여 중인 대화방 목록에서 표시 이름과 원본 방 제목을 모두 수집합니다.
 */
export function collectExistingRoomTitles(rooms: any[]): string[] {
  const out: string[] = [];
  for (const r of rooms || []) {
    if (typeof r?.displayTitle === "string" && r.displayTitle.trim()) {
      out.push(r.displayTitle.trim());
    }
    const rawRoom = Array.isArray(r?.internal_chat_room)
      ? r.internal_chat_room[0]
      : r?.internal_chat_room;
    if (typeof rawRoom?.title === "string" && rawRoom.title.trim()) {
      out.push(rawRoom.title.trim());
    }
    if (typeof r?.custom_title === "string" && r.custom_title.trim()) {
      out.push(r.custom_title.trim());
    }
  }
  return out;
}

/**
 * 동일한 대화방 이름이 이미 존재하면 뒤에 1부터 시작해 1씩 증가하는 번호를 붙여 고유한 이름을 반환합니다.
 * 예: "새 그룹 대화방" -> "새 그룹 대화방 1" -> "새 그룹 대화방 2"
 */
export function resolveUniqueGroupRoomTitle(
  desiredTitle: string,
  existingTitles: Iterable<string | null | undefined>,
  fallbackBase = "새 그룹 대화방"
): string {
  const base = (desiredTitle || "").trim() || fallbackBase;
  const used = new Set<string>();
  for (const t of existingTitles) {
    const trimmed = String(t || "").trim();
    if (trimmed) used.add(trimmed);
  }
  if (!used.has(base)) return base;

  let seq = 1;
  while (used.has(`${base} ${seq}`)) {
    seq += 1;
  }
  return `${base} ${seq}`;
}

/**
 * 이미지·문서 미리보기가 포함된 대화방을 열 때도 항상 최신 메시지(맨 아래)까지
 * 안정적으로 스크롤을 내려주는 훅.
 * - 방 진입 직후 이미지가 비동기 로드되며 높이가 늘어나도 캡처 단계 `load` 이벤트로
 *   자동 추적해 맨 아래로 고정합니다.
 * - 사용자가 직접 위로 스크롤하거나 특정 메시지로 점프(`scrollToChatMessageElement`)하면
 *   즉시 자동 고정을 해제해 사용자 조작을 방해하지 않습니다.
 */
export function useChatAutoScrollToBottom(
  scrollContainerRef: RefObject<HTMLDivElement | null>,
  activeRoomId: string | null,
  messageCount: number,
  extraSignal?: unknown
): void {
  const shouldStickRef = useRef(true);
  const settleUntilRef = useRef(0);
  const lastRoomIdRef = useRef<string | null>(null);
  const lastCountRef = useRef(0);

  // 방 전환 시 바닥 고정 + 초기 이미지 로드 보정 윈도우(2.5초) 활성화
  useEffect(() => {
    if (!activeRoomId) {
      lastRoomIdRef.current = null;
      lastCountRef.current = 0;
      return;
    }
    if (lastRoomIdRef.current !== activeRoomId) {
      lastRoomIdRef.current = activeRoomId;
      lastCountRef.current = 0;
      shouldStickRef.current = true;
      settleUntilRef.current = Date.now() + 2500;
    }
  }, [activeRoomId]);

  // 컨테이너 이벤트 리스너 (사용자 스크롤 감지 + 이미지 load 캡처 + 점프 이벤트)
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !activeRoomId) return;

    let lastClientHeight = el.clientHeight;

    const snapBottom = () => {
      if (!scrollContainerRef.current) return;
      scrollContainerRef.current.scrollTop =
        scrollContainerRef.current.scrollHeight;
    };

    const handleContainerResize = () => {
      const cur = scrollContainerRef.current;
      if (!cur) return;
      const nextHeight = cur.clientHeight;
      const delta = lastClientHeight - nextHeight;
      lastClientHeight = nextHeight;
      if (delta === 0) return;

      if (delta > 0) {
        // 모바일 소프트 키패드 상승·답장 바 노출 등으로 스크롤 영역 높이가 줄어든 경우:
        // 하단 근처였다면 최신 메시지로 즉시 밀착, 중간 스크롤 중이었다면 줄어든 높이만큼 메시지를 위로 밀어 올림
        if (shouldStickRef.current || Date.now() < settleUntilRef.current) {
          cur.scrollTop = cur.scrollHeight;
        } else {
          cur.scrollTop += delta;
        }
      } else if (shouldStickRef.current) {
        cur.scrollTop = cur.scrollHeight;
      }
    };

    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(handleContainerResize)
        : null;
    ro?.observe(el);

    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    const onVisualViewportResize = () => {
      requestAnimationFrame(handleContainerResize);
    };
    vv?.addEventListener("resize", onVisualViewportResize);

    const onUserInteract = () => {
      // 사용자가 휠/터치로 직접 조작을 시작하면 초기 강제 보정 윈도우 해제
      settleUntilRef.current = 0;
    };

    const onScroll = () => {
      if (Date.now() < settleUntilRef.current) return;
      // 키패드 열림·닫힘으로 clientHeight 가 변화 중인 프레임에서는 바닥 고정 상태를 오판해 해제하지 않음
      if (Math.abs(el.clientHeight - lastClientHeight) > 4) return;
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      shouldStickRef.current = dist <= 140;
    };

    const onMediaLoad = (ev: Event) => {
      const target = ev.target as HTMLElement | null;
      if (!target || target.tagName !== "IMG") return;
      if (shouldStickRef.current || Date.now() < settleUntilRef.current) {
        requestAnimationFrame(snapBottom);
      }
    };

    const onChatJump = () => {
      shouldStickRef.current = false;
      settleUntilRef.current = 0;
    };

    el.addEventListener("wheel", onUserInteract, { passive: true });
    el.addEventListener("touchstart", onUserInteract, { passive: true });
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("load", onMediaLoad, true);
    window.addEventListener("logica:chat-jump", onChatJump);

    return () => {
      ro?.disconnect();
      vv?.removeEventListener("resize", onVisualViewportResize);
      el.removeEventListener("wheel", onUserInteract);
      el.removeEventListener("touchstart", onUserInteract);
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("load", onMediaLoad, true);
      window.removeEventListener("logica:chat-jump", onChatJump);
    };
  }, [scrollContainerRef, activeRoomId]);

  // 메시지 최초 로드 / 신규 메시지 도착 / 타이핑 표시 변화 시 스크롤 보정
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !activeRoomId) return;

    const isInitialLoad = lastCountRef.current === 0 && messageCount > 0;
    lastCountRef.current = messageCount;

    if (isInitialLoad) {
      shouldStickRef.current = true;
      settleUntilRef.current = Date.now() + 2500;
    }

    if (!shouldStickRef.current && Date.now() >= settleUntilRef.current) {
      return;
    }

    const snapBottom = () => {
      if (!scrollContainerRef.current) return;
      scrollContainerRef.current.scrollTop =
        scrollContainerRef.current.scrollHeight;
    };

    snapBottom();
    const raf1 = requestAnimationFrame(snapBottom);
    const t1 = window.setTimeout(snapBottom, 80);
    const t2 = window.setTimeout(snapBottom, 280);

    return () => {
      cancelAnimationFrame(raf1);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [scrollContainerRef, activeRoomId, messageCount, extraSignal]);
}

/** 대화방 날짜 구분선 문구 (예: 2026년 12월 24일 (목)) */
export function formatDateDivider(iso?: string | null): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleDateString("ko-KR", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
  });
}

export function sameCalendarDay(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}
