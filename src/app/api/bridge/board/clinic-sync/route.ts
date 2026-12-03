// src/app/api/bridge/board/clinic-sync/route.ts
import { NextRequest, NextResponse } from "next/server";
import {
  recordBridgeAuditLog,
  requireBridgeCaller,
} from "@/lib/bridge/boardBridgeServer";
import { filterNonConfidentialQids } from "@/lib/confidentialExamGuard";

interface ClinicSyncItem {
  questionId: string;
  wrongStudentIds: string[];
}

export async function POST(req: NextRequest) {
  const rawBody = await req.text();
  let body: {
    tenantId?: string;
    boardAcademyId?: string;
    businessNumber?: string;
    instructorId?: string;
    classId?: string;
    lessonTitle?: string;
    items?: ClinicSyncItem[];
  } = {};

  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return NextResponse.json(
      { success: false, error: "잘못된 JSON 요청 본문입니다." },
      { status: 400 }
    );
  }

  const auth = await requireBridgeCaller(
    req,
    {
      tenantId: body.tenantId,
      boardAcademyId: body.boardAcademyId,
      businessNumber: body.businessNumber,
      instructorId: body.instructorId,
    },
    rawBody
  );

  if (!auth.ok) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status }
    );
  }

  const { supabaseAdmin, caller } = auth;
  const tenantId = caller.tenant.tenantId;
  const rawItems = Array.isArray(body.items) ? body.items.slice(0, 100) : [];

  if (rawItems.length === 0) {
    return NextResponse.json(
      { success: false, error: "동기화할 문항·학생 오답 항목(items)이 비어 있습니다." },
      { status: 400 }
    );
  }

  // 1) 대외비('입학테스트' / '진단평가') 문항 원천 제외
  const requestedQids = Array.from(
    new Set(
      rawItems
        .map((it) => String(it?.questionId || "").trim())
        .filter(Boolean)
    )
  );
  const safeQidSet = new Set(
    await filterNonConfidentialQids(supabaseAdmin, requestedQids)
  );

  // 2) 요청된 모든 학생 ID가 현재 매핑된 학원 지점(tenantId) 소속인지 엄격 검증 (교차 테넌트 오염 차단)
  const requestedStudentIds = Array.from(
    new Set(
      rawItems
        .flatMap((it) =>
          Array.isArray(it?.wrongStudentIds) ? it.wrongStudentIds : []
        )
        .map((sid) => String(sid || "").trim())
        .filter(Boolean)
    )
  );

  if (requestedStudentIds.length === 0) {
    return NextResponse.json({
      success: true,
      syncedCount: 0,
      skippedConfidentialCount: requestedQids.length - safeQidSet.size,
    });
  }

  const { data: validStudents, error: stuErr } = await supabaseAdmin
    .from("student")
    .select("student_id")
    .eq("tenant_id", tenantId)
    .in("student_id", requestedStudentIds);

  if (stuErr) {
    return NextResponse.json(
      { success: false, error: `학생 지점 검증 실패: ${stuErr.message}` },
      { status: 500 }
    );
  }

  const validStudentSet = new Set(
    (validStudents || []).map((s: any) => String(s.student_id))
  );

  const pairsToSync: Array<{ student_id: string; question_id: string }> = [];
  const dedupPairKey = new Set<string>();

  for (const item of rawItems) {
    const qid = String(item?.questionId || "").trim();
    if (!qid || !safeQidSet.has(qid)) continue;
    for (const rawSid of item.wrongStudentIds || []) {
      const sid = String(rawSid || "").trim();
      if (!sid || !validStudentSet.has(sid)) continue;
      const key = `${sid}::${qid}`;
      if (dedupPairKey.has(key)) continue;
      dedupPairKey.add(key);
      pairsToSync.push({ student_id: sid, question_id: qid });
    }
  }

  let insertedCount = 0;
  let reopenedCount = 0;

  if (pairsToSync.length > 0) {
    const targetSids = Array.from(new Set(pairsToSync.map((p) => p.student_id)));
    const targetQids = Array.from(new Set(pairsToSync.map((p) => p.question_id)));

    const { data: existingRows } = await supabaseAdmin
      .from("student_incorrect_record")
      .select("record_id, student_id, question_id")
      .in("student_id", targetSids)
      .in("question_id", targetQids);

    const existingMap = new Map<string, string>();
    for (const r of existingRows || []) {
      existingMap.set(
        `${String((r as any).student_id)}::${String((r as any).question_id)}`,
        String((r as any).record_id)
      );
    }

    const toInsert: Array<Record<string, unknown>> = [];
    const toReopenIds: string[] = [];

    for (const pair of pairsToSync) {
      const key = `${pair.student_id}::${pair.question_id}`;
      const existingRecordId = existingMap.get(key);
      if (existingRecordId) {
        toReopenIds.push(existingRecordId);
      } else {
        toInsert.push({
          student_id: pair.student_id,
          question_id: pair.question_id,
          source_type: "BOARD_LIVE",
          status: "X",
          resolved_at: null,
        });
      }
    }

    if (toInsert.length > 0) {
      const { error: insErr } = await supabaseAdmin
        .from("student_incorrect_record")
        .insert(toInsert);
      if (insErr) {
        return NextResponse.json(
          { success: false, error: `클리닉 오답 적재 실패: ${insErr.message}` },
          { status: 500 }
        );
      }
      insertedCount = toInsert.length;
    }

    if (toReopenIds.length > 0) {
      const { error: updErr } = await supabaseAdmin
        .from("student_incorrect_record")
        .update({
          status: "X",
          resolved_at: null,
          source_type: "BOARD_LIVE",
        })
        .in("record_id", toReopenIds);
      if (!updErr) {
        reopenedCount = toReopenIds.length;
      }
    }
  }

  await recordBridgeAuditLog(supabaseAdmin, {
    eventType: "BOARD_CLINIC_SYNC",
    tenantId,
    instructorId: caller.instructorId,
    boardAcademyId: caller.tenant.boardAcademyId,
    clientIp: caller.clientIp,
    summary: {
      classId: body.classId || null,
      lessonTitle: body.lessonTitle || null,
      insertedCount,
      reopenedCount,
      skippedConfidentialCount: requestedQids.length - safeQidSet.size,
    },
  });

  return NextResponse.json({
    success: true,
    syncedCount: insertedCount + reopenedCount,
    insertedCount,
    reopenedCount,
    skippedConfidentialCount: requestedQids.length - safeQidSet.size,
  });
}
