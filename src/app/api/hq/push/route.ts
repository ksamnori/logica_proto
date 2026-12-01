// src/app/api/hq/push/route.ts
import { NextRequest, NextResponse } from "next/server";
import {
  getActiveViewerMemberIdsForRoom,
  getMemberPushPreference,
  type HqPushDeviceRecord,
  readPushDevicesPayload,
  registerMemberPushDevice,
  resolveFirebaseCredentials,
  sendHqPushToMembers,
  unregisterMemberPushDevice,
  updateMemberActiveChatRoom,
  updateMemberPushPreference,
} from "@/lib/hq/pushNotificationServer";
import { apiFail, getSupabaseAdmin, requireHqCaller } from "@/lib/hq/serverAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    const supabaseAdmin = getSupabaseAdmin();
    const creds = resolveFirebaseCredentials();
    const [store, pushPrefs] = await Promise.all([
      readPushDevicesPayload(supabaseAdmin),
      getMemberPushPreference(supabaseAdmin, caller.userId),
    ]);
    const myDevices = store.devices
      .filter((d: HqPushDeviceRecord) => d.member_id === caller.userId)
      .map((d: HqPushDeviceRecord) => ({
        platform: d.platform,
        device_label: d.device_label,
        app_version: d.app_version || "1.0.0",
        updated_at: d.updated_at,
        token_tail: d.token.slice(-10),
      }));

    return NextResponse.json({
      success: true,
      data: {
        fcm_configured: Boolean(creds),
        project_id: creds?.projectId || null,
        my_device_count: myDevices.length,
        my_devices: myDevices,
        push_prefs: pushPrefs,
      },
    });
  } catch (e: unknown) {
    return apiFail(e instanceof Error ? e.message : String(e), 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    const body = await req.json();
    const action = String(body?.action || "").toUpperCase();
    const supabaseAdmin = getSupabaseAdmin();

    if (action === "REGISTER_TOKEN") {
      const token = String(body?.token || "").trim();
      if (!token || token.length < 12) {
        return apiFail("유효한 FCM 기기 토큰이 필요합니다.", 400);
      }
      const res = await registerMemberPushDevice(supabaseAdmin, {
        memberId: caller.userId,
        memberName: caller.name,
        token,
        deviceLabel: String(body?.device_label || "Android APK"),
        appVersion: String(body?.app_version || "1.0.0"),
      });
      return NextResponse.json({
        success: true,
        data: { registered: true, my_device_count: res.totalForMember },
      });
    }

    if (action === "UNREGISTER_TOKEN") {
      const token = String(body?.token || "").trim();
      await unregisterMemberPushDevice(supabaseAdmin, {
        memberId: caller.userId,
        token: token || undefined,
      });
      return NextResponse.json({
        success: true,
        data: { unregistered: true },
      });
    }

    if (action === "TEST_PUSH") {
      const result = await sendHqPushToMembers(supabaseAdmin, {
        targetMemberIds: [caller.userId],
        allowSelf: true,
        title: "🔔 본부 모바일 푸시 테스트",
        body: `${caller.name} 님의 안드로이드 앱(APK) 네이티브 알림이 정상 연결되었습니다.`,
        data: {
          targetTab: "HOME",
          eventType: "TEST_PUSH",
        },
      });
      if (!result.configured) {
        return apiFail(
          "서버에 FIREBASE_SERVICE_ACCOUNT_JSON 환경변수가 아직 설정되지 않았습니다.",
          400
        );
      }
      if (result.targetedDevices === 0) {
        return apiFail(
          "현재 계정에 등록된 안드로이드 앱(APK) 기기가 없습니다. 안드로이드 앱에서 로그인 후 다시 시도해 주세요.",
          400
        );
      }
      return NextResponse.json({
        success: true,
        data: result,
      });
    }

    if (action === "UPDATE_PUSH_PREFS") {
      const updated = await updateMemberPushPreference(supabaseAdmin, {
        memberId: caller.userId,
        messengerPushEnabled:
          typeof body?.messenger_push_enabled === "boolean"
            ? body.messenger_push_enabled
            : undefined,
        otherPushEnabled:
          typeof body?.other_push_enabled === "boolean"
            ? body.other_push_enabled
            : undefined,
      });
      return NextResponse.json({
        success: true,
        data: { push_prefs: updated },
      });
    }

    if (action === "SET_ACTIVE_CHAT_ROOM") {
      const rawRoom = body?.room_id;
      const roomId =
        typeof rawRoom === "string" && rawRoom.trim() ? rawRoom.trim() : null;
      await updateMemberActiveChatRoom(supabaseAdmin, {
        memberId: caller.userId,
        roomId,
      });
      return NextResponse.json({
        success: true,
        data: { active_room_id: roomId },
      });
    }

    if (action === "NOTIFY_CHAT_ROOM") {
      const roomId = String(body?.room_id || "").trim();
      const rawPreview = String(body?.preview || "").trim();
      if (!roomId || !rawPreview) {
        return NextResponse.json({
          success: true,
          data: { skipped: true },
        });
      }

      const [{ data: members }, { data: roomRow }, activeViewerIds] =
        await Promise.all([
          supabaseAdmin
            .from("internal_chat_member")
            .select("instructor_id, is_active")
            .eq("room_id", roomId),
          supabaseAdmin
            .from("internal_chat_room")
            .select("title, room_type")
            .eq("room_id", roomId)
            .maybeSingle(),
          getActiveViewerMemberIdsForRoom(supabaseAdmin, roomId),
        ]);

      // 발신자 본인 및 현재 이 대화방을 화면에 띄워 두고 대화 중인 활성 참여자는 푸시 알림 제외!
      const recipientIds = (members || [])
        .filter((m: { instructor_id?: string; is_active?: boolean | null }) =>
          Boolean(m?.instructor_id)
        )
        .map((m: { instructor_id?: string }) => String(m.instructor_id))
        .filter(
          (id: string) => id !== caller.userId && !activeViewerIds.has(id)
        );

      if (recipientIds.length === 0) {
        return NextResponse.json({
          success: true,
          data: { targetedDevices: 0, sentCount: 0 },
        });
      }

      const isGroup = String(roomRow?.room_type || "").toUpperCase() === "GROUP";
      const roomTitle = String(roomRow?.title || "").trim();
      const senderLabel = caller.jobTitle
        ? `${caller.name} ${caller.jobTitle}`
        : caller.name;
      const pushTitle =
        isGroup && roomTitle
          ? `💬 ${roomTitle}`
          : `💬 ${senderLabel}`;
      const snippet =
        rawPreview.length > 90 ? `${rawPreview.slice(0, 90)}…` : rawPreview;
      const pushBody =
        isGroup && roomTitle ? `${caller.name}: ${snippet}` : snippet;

      const result = await sendHqPushToMembers(supabaseAdmin, {
        targetMemberIds: recipientIds,
        excludeMemberId: caller.userId,
        title: pushTitle,
        body: pushBody,
        data: {
          targetTab: "MESSENGER",
          roomId,
          roomName: isGroup && roomTitle ? roomTitle : senderLabel,
          eventType: "CHAT_MESSAGE",
        },
      });

      return NextResponse.json({
        success: true,
        data: result,
      });
    }

    return apiFail("지원하지 않는 푸시 요청입니다.", 400);
  } catch (e: unknown) {
    return apiFail(e instanceof Error ? e.message : String(e), 500);
  }
}
