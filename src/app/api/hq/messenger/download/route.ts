// src/app/api/hq/messenger/download/route.ts
import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  json: "application/json; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  hwp: "application/x-hwp",
  hwpx: "application/hwp+zip",
  zip: "application/zip",
};

function isAllowedStorageUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    const supaEnv = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
    if (supaEnv) {
      try {
        const supaHost = new URL(supaEnv).hostname.toLowerCase();
        if (parsed.hostname.toLowerCase() === supaHost) {
          return true;
        }
      } catch {
        // ignore
      }
    }
    return (
      parsed.hostname.toLowerCase().endsWith(".supabase.co") &&
      parsed.pathname.includes("/storage/v1/object/")
    );
  } catch {
    return false;
  }
}

export async function GET(req: NextRequest) {
  try {
    const rawUrl = (req.nextUrl.searchParams.get("url") || "").trim();
    const rawName = (req.nextUrl.searchParams.get("name") || "attachment").trim();
    const mode =
      req.nextUrl.searchParams.get("mode") === "inline" ? "inline" : "attachment";

    if (!rawUrl || !isAllowedStorageUrl(rawUrl)) {
      return NextResponse.json(
        { success: false, error: "유효하지 않은 첨부파일 경로입니다." },
        { status: 400 }
      );
    }

    const upstream = await fetch(rawUrl);
    if (!upstream.ok || !upstream.body) {
      return NextResponse.json(
        { success: false, error: "원본 첨부파일을 불러오지 못했습니다." },
        { status: 502 }
      );
    }

    const safeName = rawName.replace(/[\r\n"]/g, "_") || "attachment";
    const ext = (safeName.split(".").pop() || "bin").toLowerCase();
    const fallbackAscii = `file.${ext.replace(/[^a-z0-9]/g, "") || "bin"}`;
    const encodedUtf8 = encodeURIComponent(safeName);

    const upstreamType = (upstream.headers.get("content-type") || "").toLowerCase();
    const resolvedType =
      MIME_BY_EXT[ext] ||
      (upstreamType && upstreamType !== "application/octet-stream"
        ? upstreamType
        : "application/octet-stream");

    const headers = new Headers();
    headers.set("Content-Type", resolvedType);
    headers.set(
      "Content-Disposition",
      `${mode}; filename="${fallbackAscii}"; filename*=UTF-8''${encodedUtf8}`
    );
    const contentLength = upstream.headers.get("content-length");
    if (contentLength) {
      headers.set("Content-Length", contentLength);
    }
    headers.set("Cache-Control", "private, max-age=3600");

    return new NextResponse(upstream.body, {
      status: 200,
      headers,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "파일 다운로드 중 오류가 발생했습니다.";
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
