// src/lib/hq/chatMessageHelper.ts
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";

export const ROOM_PINS_STORAGE_KEY = "hq_chat_room_pins_v1";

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

export interface ParsedChatMessage {
  reply: ChatReplyMeta | null;
  attachment: ChatAttachmentMeta | null;
  text: string;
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
    return { reply: null, attachment: null, text: "" };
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

  if (parsed.attachment) {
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
  const el = document.getElementById(`chat-msg-${messageId}`);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  el.classList.add("ring-2", "ring-amber-400", "rounded-2xl");
  window.setTimeout(() => {
    el.classList.remove("ring-2", "ring-amber-400", "rounded-2xl");
  }, 1600);
}
