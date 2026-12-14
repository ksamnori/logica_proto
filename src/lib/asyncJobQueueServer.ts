// src/lib/asyncJobQueueServer.ts
import { after, NextRequest } from "next/server";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import {
  SB_ACCESS_COOKIE,
  STAFF_SESSION_COOKIE,
  verifyStaffSessionToken,
} from "./staffSessionServer";

export const ASYNC_ARTIFACTS_BUCKET = "system_images";

export type AsyncJobType =
  | "EXAM_PDF"
  | "MEETING_STT_MINUTES"
  | "GEMINI_PARSE";

export type AsyncJobStatus = "QUEUED" | "PROCESSING" | "SUCCEEDED" | "FAILED";

export interface AsyncJobRow {
  job_id: string;
  job_type: AsyncJobType | string;
  status: AsyncJobStatus;
  progress: number;
  stage_label: string;
  created_by: string;
  dedupe_key: string | null;
  input_meta: Record<string, any>;
  result_data: any;
  artifact_storage_path: string | null;
  artifact_filename: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  expires_at: string;
}

export interface AuthenticatedStaffCaller {
  userId: string;
  isSuperAdmin: boolean;
  rawAccessToken: string | null;
}

export interface AsyncJobExecutionHelpers {
  jobId: string;
  supabaseAdmin: SupabaseClient;
  updateProgress: (progress: number, stageLabel: string, partialResult?: any) => Promise<void>;
  uploadArtifact: (params: {
    bytes: Uint8Array | Buffer;
    contentType: string;
    storagePath: string;
    downloadFilename: string;
  }) => Promise<string>;
}

const QUEUE_UNAVAILABLE_COOLDOWN_MS = 60_000;
let queueTableUnavailableUntil = 0;

import {
  ensureCleanSupabaseServerEnv,
  getCleanSupabaseServiceRoleKey,
  getCleanSupabaseUrl,
} from "./supabaseEnvSanitizer";

ensureCleanSupabaseServerEnv();

export function getAsyncQueueSupabaseAdmin(): SupabaseClient {
  return createClient(
    getCleanSupabaseUrl(),
    getCleanSupabaseServiceRoleKey(),
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
}

function isMissingAsyncQueueTableError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || err.details || "");
  if (code === "42P01" || code === "PGRST205") return true;
  return (
    /async_job_queue/i.test(msg) &&
    /(does not exist|schema cache|Could not find the table)/i.test(msg)
  );
}

export function extractRawAccessToken(req: NextRequest): string | null {
  let token = req.headers
    .get("authorization")
    ?.replace(/^Bearer\s+/i, "")
    .trim();
  if (!token) token = req.cookies.get(SB_ACCESS_COOKIE)?.value;
  if (!token) {
    const authCookie = req.cookies
      .getAll()
      .find((c) => c.name.startsWith("sb-") && c.name.endsWith("-auth-token"));
    if (authCookie) {
      try {
        const parsed = JSON.parse(authCookie.value);
        if (Array.isArray(parsed) && parsed[0]) token = String(parsed[0]);
      } catch {
        // ignore malformed cookie
      }
    }
  }
  return token && token !== "undefined" && token !== "null" ? token : null;
}

/**
 * 교직원·본부 구성원 요청 인증 (서명된 httpOnly 세션 쿠키 패스트패스 + Bearer 토큰 폴백)
 */
export async function authenticateStaffRequest(
  req: NextRequest
): Promise<AuthenticatedStaffCaller | null> {
  const rawAccessToken = extractRawAccessToken(req);
  const staffCookieVal = req.cookies.get(STAFF_SESSION_COOKIE)?.value;

  if (staffCookieVal) {
    const verified = await verifyStaffSessionToken(staffCookieVal);
    if (verified?.userId) {
      return {
        userId: verified.userId,
        isSuperAdmin: verified.isSuperAdmin,
        rawAccessToken,
      };
    }
  }

  if (!rawAccessToken) return null;

  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || "",
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "",
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser(rawAccessToken);

  if (error || !user?.id) return null;

  return {
    userId: user.id,
    isSuperAdmin: false,
    rawAccessToken,
  };
}

async function triggerProbabilisticCleanup(
  supabaseAdmin: SupabaseClient
): Promise<void> {
  if (Math.random() >= 0.08) return;
  try {
    const { data: paths } = await supabaseAdmin.rpc(
      "cleanup_expired_async_jobs",
      { p_batch_limit: 40 }
    );
    if (Array.isArray(paths) && paths.length > 0) {
      const cleanPaths = paths
        .map((p) => String(p || "").trim())
        .filter(Boolean);
      if (cleanPaths.length > 0) {
        await supabaseAdmin.storage
          .from(ASYNC_ARTIFACTS_BUCKET)
          .remove(cleanPaths)
          .catch(() => {});
      }
    }
  } catch {
    // ignore cleanup errors
  }
}

export async function createSignedArtifactDownloadUrl(
  supabaseAdmin: SupabaseClient,
  storagePath: string | null | undefined,
  downloadFilename?: string | null
): Promise<string | null> {
  if (!storagePath) return null;
  const { data, error } = await supabaseAdmin.storage
    .from(ASYNC_ARTIFACTS_BUCKET)
    .createSignedUrl(
      storagePath,
      600,
      downloadFilename ? { download: downloadFilename } : undefined
    );
  if (error || !data?.signedUrl) return null;
  return data.signedUrl;
}

export type EnqueueJobOutcome =
  | {
      available: true;
      reusedCompleted: true;
      job: AsyncJobRow;
      downloadUrl: string | null;
    }
  | {
      available: true;
      reusedCompleted: false;
      job: AsyncJobRow;
    }
  | {
      available: false;
    };

/**
 * 비동기 작업을 큐(public.async_job_queue)에 등록하고 Next.js 16 `after()`로 백그라운드 실행을 예약합니다.
 * - 동일 dedupeKey로 이미 실행 중이거나 유효기간 내 완료된 아티팩트가 있으면 중복 실행 없이 즉시 재사용합니다.
 * - DB에 async_job_queue 테이블이 아직 생성되지 않은 경우 `{ available: false }`를 반환하여 동기식 폴백을 유도합니다.
 */
export async function enqueueAndScheduleAsyncJob<TResult = any>(params: {
  jobType: AsyncJobType;
  createdBy: string;
  initialStageLabel: string;
  dedupeKey?: string | null;
  reuseSucceededWithinSec?: number;
  ttlHours?: number;
  inputMeta?: Record<string, any>;
  worker: (helpers: AsyncJobExecutionHelpers) => Promise<{
    resultData?: TResult;
    artifactStoragePath?: string | null;
    artifactFilename?: string | null;
    finalStageLabel?: string;
  }>;
}): Promise<EnqueueJobOutcome> {
  if (Date.now() < queueTableUnavailableUntil) {
    return { available: false };
  }

  const supabaseAdmin = getAsyncQueueSupabaseAdmin();
  const now = Date.now();
  const cleanDedupe = params.dedupeKey ? params.dedupeKey.trim() : null;

  // 1) 중복 실행 방지 및 최신 결과 캐시 재사용 검사
  if (cleanDedupe) {
    const { data: existingRows, error: lookupErr } = await supabaseAdmin
      .from("async_job_queue")
      .select("*")
      .eq("dedupe_key", cleanDedupe)
      .gt("expires_at", new Date(now).toISOString())
      .order("created_at", { ascending: false })
      .limit(3);

    if (lookupErr) {
      if (isMissingAsyncQueueTableError(lookupErr)) {
        queueTableUnavailableUntil = now + QUEUE_UNAVAILABLE_COOLDOWN_MS;
        return { available: false };
      }
    } else if (Array.isArray(existingRows) && existingRows.length > 0) {
      for (const candidate of existingRows as AsyncJobRow[]) {
        const updatedMs = new Date(candidate.updated_at).getTime();
        // 최근 3분 이내 활발히 진행 중인 동일 작업이 있으면 그대로 합류
        if (
          (candidate.status === "QUEUED" || candidate.status === "PROCESSING") &&
          now - updatedMs < 180_000
        ) {
          return {
            available: true,
            reusedCompleted: false,
            job: candidate,
          };
        }
        // 재사용 허용 시간 내 완료된 성공 작업이 있으면 즉시 반환 (0.1초 캐시 히트)
        if (
          candidate.status === "SUCCEEDED" &&
          (params.reuseSucceededWithinSec ?? 0) > 0 &&
          now - updatedMs < (params.reuseSucceededWithinSec ?? 0) * 1000
        ) {
          if (candidate.artifact_storage_path) {
            const signedUrl = await createSignedArtifactDownloadUrl(
              supabaseAdmin,
              candidate.artifact_storage_path,
              candidate.artifact_filename
            );
            if (signedUrl) {
              return {
                available: true,
                reusedCompleted: true,
                job: candidate,
                downloadUrl: signedUrl,
              };
            }
          } else {
            return {
              available: true,
              reusedCompleted: true,
              job: candidate,
              downloadUrl: null,
            };
          }
        }
      }
    }
  }

  const ttlHours = Math.max(1, params.ttlHours ?? 6);
  const expiresAtIso = new Date(now + ttlHours * 3600_000).toISOString();

  const { data: created, error: insertErr } = await supabaseAdmin
    .from("async_job_queue")
    .insert({
      job_type: params.jobType,
      status: "QUEUED",
      progress: 5,
      stage_label: params.initialStageLabel,
      created_by: params.createdBy,
      dedupe_key: cleanDedupe,
      input_meta: params.inputMeta || {},
      expires_at: expiresAtIso,
    })
    .select("*")
    .single();

  if (insertErr || !created) {
    if (isMissingAsyncQueueTableError(insertErr)) {
      queueTableUnavailableUntil = now + QUEUE_UNAVAILABLE_COOLDOWN_MS;
      return { available: false };
    }
    throw new Error(
      `비동기 작업 큐 생성 실패: ${insertErr?.message || "알 수 없는 오류"}`
    );
  }

  const jobRow = created as AsyncJobRow;
  const jobId = jobRow.job_id;

  // Next.js 16 공식 after() API로 HTTP 응답 반환 직후 백그라운드 워커 실행
  after(async () => {
    const bgSupabase = getAsyncQueueSupabaseAdmin();
    void triggerProbabilisticCleanup(bgSupabase);

    let uploadedPath: string | null = null;
    let uploadedFilename: string | null = null;

    const helpers: AsyncJobExecutionHelpers = {
      jobId,
      supabaseAdmin: bgSupabase,
      updateProgress: async (
        progress: number,
        stageLabel: string,
        partialResult?: any
      ) => {
        const clamped = Math.max(0, Math.min(99, Math.round(progress)));
        const patch: Record<string, any> = {
          status: "PROCESSING",
          progress: clamped,
          stage_label: stageLabel,
          updated_at: new Date().toISOString(),
        };
        if (partialResult !== undefined) {
          patch.result_data = partialResult;
        }
        await bgSupabase
          .from("async_job_queue")
          .update(patch)
          .eq("job_id", jobId);
      },
      uploadArtifact: async ({
        bytes,
        contentType,
        storagePath,
        downloadFilename,
      }) => {
        const { error: upErr } = await bgSupabase.storage
          .from(ASYNC_ARTIFACTS_BUCKET)
          .upload(storagePath, bytes, {
            contentType,
            cacheControl: "3600",
            upsert: true,
          });
        if (upErr) {
          throw new Error(`결과 파일 스토리지 업로드 실패: ${upErr.message}`);
        }
        uploadedPath = storagePath;
        uploadedFilename = downloadFilename;
        return storagePath;
      },
    };

    try {
      await helpers.updateProgress(10, params.initialStageLabel);
      const out = await params.worker(helpers);
      const nowDone = new Date().toISOString();

      await bgSupabase
        .from("async_job_queue")
        .update({
          status: "SUCCEEDED",
          progress: 100,
          stage_label: out.finalStageLabel || "완료되었습니다.",
          result_data: out.resultData ?? null,
          artifact_storage_path:
            out.artifactStoragePath !== undefined
              ? out.artifactStoragePath
              : uploadedPath,
          artifact_filename:
            out.artifactFilename !== undefined
              ? out.artifactFilename
              : uploadedFilename,
          updated_at: nowDone,
          completed_at: nowDone,
        })
        .eq("job_id", jobId);
    } catch (err: any) {
      const errMsg = String(err?.message || err || "백그라운드 처리 오류").slice(
        0,
        1000
      );
      const nowFail = new Date().toISOString();
      await bgSupabase
        .from("async_job_queue")
        .update({
          status: "FAILED",
          stage_label: "작업 실패",
          error_message: errMsg,
          updated_at: nowFail,
          completed_at: nowFail,
        })
        .eq("job_id", jobId);
    }
  });

  return {
    available: true,
    reusedCompleted: false,
    job: jobRow,
  };
}
