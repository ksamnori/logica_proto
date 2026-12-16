// src/app/api/bridge/sso/issue/route.ts
import { NextRequest, NextResponse } from "next/server";
import {
  getBridgeSharedSecret,
  issueBoardSsoHandoff,
  requireAcademyStaffForSso,
} from "@/lib/bridge/boardBridgeServer";

export async function POST(req: NextRequest) {
  const secretRes = getBridgeSharedSecret();
  if (!secretRes.ok) {
    return NextResponse.json(
      { success: false, code: "BRIDGE_SECRET_MISSING", error: secretRes.error },
      { status: 503 }
    );
  }

  let body: { tenantId?: string; returnPath?: string } = {};
  try {
    body = await req.json();
  } catch {
    // empty body allowed
  }

  const auth = await requireAcademyStaffForSso(req, body.tenantId || null);
  if (!auth.ok) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status }
    );
  }

  const handoff = await issueBoardSsoHandoff({
    supabaseAdmin: auth.supabaseAdmin,
    staff: auth.staff,
    secret: secretRes.secret,
    clientIp: auth.clientIp,
    returnPath: body.returnPath || "/my",
  });

  return NextResponse.json({
    success: true,
    callbackUrl: handoff.callbackUrl,
    returnPath: handoff.returnPath,
    launchUrl: handoff.launchUrl,
    token: handoff.token,
    boardBaseUrl: handoff.boardBaseUrl,
    expiresAt: handoff.expiresAt,
    noncePersisted: handoff.noncePersisted,
    staff: {
      instructorId: auth.staff.instructorId,
      name: auth.staff.name,
      role: auth.staff.role,
      isBranchAdmin: auth.staff.isBranchAdmin,
    },
    tenant: auth.staff.tenant,
  });
}
