// src/app/api/async-jobs/[jobId]/route.ts
import { NextRequest, NextResponse } from "next/server";
import {
  type AsyncJobRow,
  authenticateStaffRequest,
  createSignedArtifactDownloadUrl,
  getAsyncQueueSupabaseAdmin,
} from "@/lib/asyncJobQueueServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ jobId: string }> }
) {
  try {
    const caller = await authenticateStaffRequest(req);
    if (!caller) {
      return NextResponse.json(
        { success: false, error: "인증 세션이 만료되었습니다. 다시 로그인해 주세요." },
        { status: 401 }
      );
    }

    const { jobId } = await params;
    const cleanId = String(jobId || "").trim();
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        cleanId
      )
    ) {
      return NextResponse.json(
        { success: false, error: "유효하지 않은 작업 ID입니다." },
        { status: 400 }
      );
    }

    const supabaseAdmin = getAsyncQueueSupabaseAdmin();
    const { data, error } = await supabaseAdmin
      .from("async_job_queue")
      .select("*")
      .eq("job_id", cleanId)
      .maybeSingle();

    if (error || !data) {
      return NextResponse.json(
        { success: false, error: "작업을 찾을 수 없거나 만료되었습니다." },
        { status: 404 }
      );
    }

    const row = data as AsyncJobRow;
    if (row.created_by !== caller.userId && !caller.isSuperAdmin) {
      // 동일 시험지 PDF 중복 방지(dedupe_key)로 합류한 경우에는 교직원 열람 허용
      if (row.job_type !== "EXAM_PDF") {
        return NextResponse.json(
          { success: false, error: "본인이 요청한 작업만 조회할 수 있습니다." },
          { status: 403 }
        );
      }
    }

    let downloadUrl: string | null = null;
    if (row.status === "SUCCEEDED" && row.artifact_storage_path) {
      downloadUrl = await createSignedArtifactDownloadUrl(
        supabaseAdmin,
        row.artifact_storage_path,
        row.artifact_filename
      );
    }

    return NextResponse.json({
      success: true,
      job: {
        jobId: row.job_id,
        jobType: row.job_type,
        status: row.status,
        progress: row.progress,
        stageLabel: row.stage_label,
        resultData: row.result_data ?? null,
        downloadUrl,
        artifactFilename: row.artifact_filename ?? null,
        errorMessage: row.error_message ?? null,
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "작업 상태 조회 오류" },
      { status: 500 }
    );
  }
}
