// src/app/api/taxonomy-master/route.ts
// 전 페이지 공용 분류 마스터 단일 로더 API
// - DB 테이블(master_category, master_item, thinking_category)을 유일한 정본으로 읽고 정규화한 스냅샷을 반환합니다.
// - 클라이언트가 ?clientVersion=... 을 전달했을 때 서버 정본 해시와 일치하면 본문 재전송 없이 unchanged=true 만 즉시 응답합니다.

import { NextRequest, NextResponse } from "next/server";
import { getClinicServiceClient } from "@/lib/clinicServerClients";
import { getServerTaxonomyMaster } from "@/lib/taxonomyMasterServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const forceRefresh = searchParams.get("refresh") === "1";
    const metaOnly = searchParams.get("meta") === "1";
    const clientVersion = String(
      searchParams.get("clientVersion") ||
        req.headers.get("if-none-match")?.replace(/^"|"$/g, "") ||
        ""
    ).trim();

    const db = getClinicServiceClient() || undefined;
    const snapshot = await getServerTaxonomyMaster({ db, forceRefresh });

    const responseHeaders = {
      ETag: `"${snapshot.version}"`,
      "Cache-Control": "private, no-cache, must-revalidate",
    };

    if (metaOnly) {
      return NextResponse.json(
        {
          success: true,
          version: snapshot.version,
          builtAt: snapshot.builtAt,
          counts: {
            categories: snapshot.categories.length,
            items: snapshot.items.length,
            thinking: snapshot.thinking.length,
          },
        },
        { headers: responseHeaders }
      );
    }

    if (!forceRefresh && clientVersion && clientVersion === snapshot.version) {
      return NextResponse.json(
        {
          success: true,
          unchanged: true,
          version: snapshot.version,
          builtAt: snapshot.builtAt,
        },
        { headers: responseHeaders }
      );
    }

    return NextResponse.json(
      {
        success: true,
        unchanged: false,
        version: snapshot.version,
        builtAt: snapshot.builtAt,
        categories: snapshot.categories,
        items: snapshot.items,
        thinking: snapshot.thinking,
      },
      { headers: responseHeaders }
    );
  } catch (err: any) {
    console.error("[/api/taxonomy-master GET] 오류:", err);
    return NextResponse.json(
      {
        success: false,
        error:
          err?.message ||
          "분류 마스터 데이터를 불러오는 중 서버 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}
