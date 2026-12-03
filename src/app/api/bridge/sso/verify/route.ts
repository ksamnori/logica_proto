// src/app/api/bridge/sso/verify/route.ts
import { NextRequest, NextResponse } from "next/server";
import {
  getBridgeSharedSecret,
  issueBridgeSessionToken,
  recordBridgeAuditLog,
  resolveBoardMappedTenant,
  verifyBoardServerAuth,
  verifyBridgeToken,
} from "@/lib/bridge/boardBridgeServer";
import { extractClientIp } from "@/lib/hq/auditLogServer";
import { getSupabaseAdmin } from "@/lib/hq/serverAuth";

export async function POST(req: NextRequest) {
  const secretRes = getBridgeSharedSecret();
  if (!secretRes.ok) {
    return NextResponse.json(
      { success: false, error: secretRes.error },
      { status: 503 }
    );
  }

  const rawBody = await req.text();
  const s2s = verifyBoardServerAuth(req, secretRes.secret, rawBody);
  if (!s2s.ok) {
    return NextResponse.json({ success: false, error: s2s.error }, { status: 401 });
  }

  let body: {
    token?: string;
    boardAcademyId?: string;
    businessNumber?: string;
  } = {};
  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return NextResponse.json(
      { success: false, error: "잘못된 JSON 요청 본문입니다." },
      { status: 400 }
    );
  }

  const token = String(body.token || "").trim();
  if (!token) {
    return NextResponse.json(
      { success: false, error: "검증할 SSO 토큰(token)이 누락되었습니다." },
      { status: 400 }
    );
  }

  const verified = verifyBridgeToken(token, secretRes.secret, "sso_handoff");
  if (!verified.ok) {
    return NextResponse.json(
      { success: false, error: verified.error },
      { status: verified.status }
    );
  }

  const supabaseAdmin = getSupabaseAdmin();
  const clientIp = extractClientIp(req);
  const handoff = verified.payload;

  // 1회용 논스(jti) 원자적 소비 — 재전송(Replay) 공격 차단
  const { data: nonceRows, error: nonceRpcErr } = await supabaseAdmin.rpc(
    "consume_bridge_sso_nonce",
    {
      p_jti: handoff.jti,
      p_consumed_ip: clientIp,
    }
  );

  if (!nonceRpcErr && Array.isArray(nonceRows) && nonceRows.length > 0) {
    const row = nonceRows[0] as { ok: boolean; reason: string };
    if (!row.ok) {
      await recordBridgeAuditLog(supabaseAdmin, {
        eventType: "SSO_HANDOFF_REJECTED",
        tenantId: handoff.tenantId,
        instructorId: handoff.sub,
        boardAcademyId: body.boardAcademyId || handoff.boardAcademyId,
        clientIp,
        summary: { jti: handoff.jti, reason: row.reason },
      });

      const status = row.reason === "NONCE_ALREADY_CONSUMED" ? 409 : 401;
      return NextResponse.json(
        {
          success: false,
          code: row.reason,
          error:
            row.reason === "NONCE_ALREADY_CONSUMED"
              ? "이미 사용된 일회용 SSO 티켓입니다. 학원 포털에서 다시 전자칠판을 실행해 주세요."
              : "만료되었거나 유효하지 않은 SSO 티켓입니다.",
        },
        { status }
      );
    }
  }

  // 현직 강사 계정 상태 실시간 재검증 (발급 직후 퇴직/정지 여부 확인)
  const { data: inst } = await supabaseAdmin
    .from("instructor")
    .select("instructor_id, name, email, role, position, status")
    .eq("instructor_id", handoff.sub)
    .maybeSingle();

  if (!inst || ["퇴직", "퇴사", "가입대기"].includes(String(inst.status || "재직"))) {
    return NextResponse.json(
      { success: false, error: "비활성화된 교직원 계정입니다." },
      { status: 403 }
    );
  }

  let mappedTenant = await resolveBoardMappedTenant(supabaseAdmin, {
    tenantId: handoff.tenantId,
    boardAcademyId: body.boardAcademyId || handoff.boardAcademyId,
    businessNumber: body.businessNumber || handoff.businessNumberDigits,
  });

  if (!mappedTenant) {
    return NextResponse.json(
      { success: false, error: "매핑 가능한 학원 지점 정보를 찾을 수 없습니다." },
      { status: 404 }
    );
  }

  // logica_board 가 자신의 학원 고유 ID(boardAcademyId)를 전달했고 아직 비어있다면 자동 연결
  const incomingBoardId = String(body.boardAcademyId || "").trim();
  if (incomingBoardId && !mappedTenant.boardAcademyId) {
    const { error: bindErr } = await supabaseAdmin
      .from("academy_tenant")
      .update({ board_academy_id: incomingBoardId })
      .eq("tenant_id", mappedTenant.tenantId)
      .is("board_academy_id", null);
    if (!bindErr) {
      mappedTenant = { ...mappedTenant, boardAcademyId: incomingBoardId };
    }
  }

  const session = issueBridgeSessionToken(handoff, mappedTenant, secretRes.secret);

  await recordBridgeAuditLog(supabaseAdmin, {
    eventType: "SSO_HANDOFF_VERIFIED",
    tenantId: mappedTenant.tenantId,
    instructorId: handoff.sub,
    boardAcademyId: mappedTenant.boardAcademyId,
    clientIp,
    summary: { jti: handoff.jti },
  });

  return NextResponse.json({
    success: true,
    bridgeSessionToken: session.bridgeSessionToken,
    sessionExpiresAt: session.expiresAt,
    teacher: {
      instructorId: String(inst.instructor_id),
      name: String(inst.name || handoff.name),
      email: String(inst.email || handoff.email),
      role: String(inst.role || handoff.role),
      position: String(inst.position || handoff.position),
      isBranchAdmin: handoff.isBranchAdmin,
    },
    tenant: mappedTenant,
  });
}
