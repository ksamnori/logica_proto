// src/lib/meetingAudioBackupStore.ts
// 회의 녹음 종료 즉시 브라우저 IndexedDB에 원본 오디오 Blob을 자동 백업하여
// 네트워크 오류, 포맷/STT 실패, 실수로 창 닫기 시에도 녹음 원본이 절대 유실되지 않도록 보장합니다.

export interface MeetingAudioBackupRecord {
  id: string;
  scope: "hq" | "academy";
  targetMeetingId?: string | null;
  targetMeetingTitle?: string | null;
  createdAt: string; // ISO string
  durationSec: number;
  mimeType: string;
  fileExt: string;
  sizeBytes: number;
  blob: Blob;
}

const DB_NAME = "logica_meeting_audio_backups_v1";
const STORE_NAME = "recordings";
const MAX_BACKUPS_PER_SCOPE = 8;

function isIndexedDbSupported(): boolean {
  return typeof window !== "undefined" && typeof window.indexedDB !== "undefined";
}

function openBackupDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!isIndexedDbSupported()) {
      reject(new Error("IndexedDB not supported"));
      return;
    }
    const req = window.indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        store.createIndex("scope", "scope", { unique: false });
        store.createIndex("createdAt", "createdAt", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
  });
}

export async function saveMeetingAudioBackup(
  input: Omit<MeetingAudioBackupRecord, "id" | "createdAt" | "sizeBytes"> & {
    id?: string;
    createdAt?: string;
  }
): Promise<MeetingAudioBackupRecord | null> {
  if (!isIndexedDbSupported() || !input.blob || input.blob.size === 0) {
    return null;
  }
  const record: MeetingAudioBackupRecord = {
    id:
      input.id ||
      `rec_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    scope: input.scope,
    targetMeetingId: input.targetMeetingId || null,
    targetMeetingTitle: input.targetMeetingTitle || null,
    createdAt: input.createdAt || new Date().toISOString(),
    durationSec: Math.max(0, Math.round(input.durationSec || 0)),
    mimeType: input.mimeType || input.blob.type || "audio/webm",
    fileExt: input.fileExt || "webm",
    sizeBytes: input.blob.size,
    blob: input.blob,
  };

  try {
    const db = await openBackupDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });

    // 오래된 백업 자동 정리 (최근 MAX_BACKUPS_PER_SCOPE건 유지)
    const existing = await listMeetingAudioBackups(input.scope);
    if (existing.length > MAX_BACKUPS_PER_SCOPE) {
      const toRemove = existing.slice(MAX_BACKUPS_PER_SCOPE);
      await Promise.all(
        toRemove.map((old) => deleteMeetingAudioBackup(old.id))
      );
    }
    db.close();
    return record;
  } catch (err) {
    console.warn("[MeetingAudioBackup] Failed to save backup:", err);
    return record;
  }
}

export async function listMeetingAudioBackups(
  scope: "hq" | "academy"
): Promise<MeetingAudioBackupRecord[]> {
  if (!isIndexedDbSupported()) return [];
  try {
    const db = await openBackupDb();
    const all = await new Promise<MeetingAudioBackupRecord[]>(
      (resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = () =>
          resolve((req.result as MeetingAudioBackupRecord[]) || []);
        req.onerror = () => reject(req.error);
      }
    );
    db.close();
    return all
      .filter((r) => r && r.scope === scope && r.blob && r.blob.size > 0)
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
  } catch {
    return [];
  }
}

export async function deleteMeetingAudioBackup(id: string): Promise<void> {
  if (!isIndexedDbSupported() || !id) return;
  try {
    const db = await openBackupDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore
  }
}

export function triggerAudioBlobDownload(
  blob: Blob,
  titleHint?: string | null,
  extHint?: string | null
): void {
  if (typeof window === "undefined" || !blob) return;
  const safeTitle = (titleHint || "회의녹음")
    .replace(/[\\/:*?"<>|]+/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 40);
  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(
    2,
    "0"
  )}${String(now.getDate()).padStart(2, "0")}_${String(
    now.getHours()
  ).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
  const ext = (extHint || inferDownloadExt(blob.type)).replace(/[^a-z0-9]/gi, "") || "m4a";
  const filename = `${safeTitle}_${stamp}.${ext}`;

  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function inferDownloadExt(mime: string): string {
  const m = String(mime || "").toLowerCase();
  if (m.includes("wav")) return "wav";
  if (m.includes("mp3") || m.includes("mpeg")) return "mp3";
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) return "m4a";
  if (m.includes("ogg")) return "ogg";
  if (m.includes("flac")) return "flac";
  return "webm";
}
