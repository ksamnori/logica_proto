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
import {
  getOrCreateWebPushVapidKeys,
  readWebPushSubscriptions,
  registerWebPushSubscription,
  sendWebPushToMembers,
  unregisterWebPushSubscription,
} from "@/lib/hq/webPushServer";
import {
  apiFail,
  extractBearerOrCookieToken,
  getSupabaseAdmin,
  requireHqCaller,
} from "@/lib/hq/serverAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface PushCaller {
  userId: string;
  name: string;
  jobTitle: string;
  isHq: boolean;
}

/**
 * 본부 구성원(requireHqCaller) + 학원 구성원(재직 instructor) 모두 Web Push 구독 및 메신저 알림 발송 허용
 */
async function requirePushCaller(
  req: NextRequest
): Promise<PushCaller | NextResponse> {
  const hqResult = await requireHqCaller(req);
  if (!(hqResult instanceof NextResponse)) {
    return {
      userId: hqResult.userId,
      name: hqResult.name,
      jobTitle: hqResult.jobTitle || "",
      isHq: true,
    };
  }

  const token = extractBearerOrCookieToken(req);
  if (!token) return hqResult;

  const supabaseAdmin = getSupabaseAdmin();
  const { data: authData, error: authErr } =
    await supabaseAdmin.auth.getUser(token);
  if (authErr || !authData?.user) return hqResult;

  const userId = authData.user.id;
  const { data: inst } = await supabaseAdmin
    .from("instructor")
    .select("instructor_id, name, position, chat_position, status")
    .eq("instructor_id", userId)
    .maybeSingle();

  if (!inst) return hqResult;
  const statusStr = String(inst.status || "").trim();
  if (statusStr === "퇴사" || statusStr === "퇴직") {
    return apiFail("재직 중인 구성원만 알림 기능을 사용할 수 있습니다.", 403);
  }

  return {
    userId,
    name: String(inst.name || "선생님"),
    jobTitle: String(inst.chat_position || inst.position || ""),
    isHq: false,
  };
}

export async function GET(req: NextRequest) {
  try {
    const caller = await requirePushCaller(req);
    if (caller instanceof NextResponse) return caller;

    const supabaseAdmin = getSupabaseAdmin();
    const creds = resolveFirebaseCredentials();
    const [store, pushPrefs, vapid, webSubs] = await Promise.all([
      readPushDevicesPayload(supabaseAdmin),
      getMemberPushPreference(supabaseAdmin, caller.userId),
      getOrCreateWebPushVapidKeys(supabaseAdmin),
      readWebPushSubscriptions(supabaseAdmin),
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

    const myWebSubs = webSubs
      .filter((s) => s.member_id === caller.userId)
      .map((s) => ({
        portal: s.portal,
        device_label: s.device_label,
        updated_at: s.updated_at,
        endpoint_tail: s.endpoint.slice(-12),
      }));

    return NextResponse.json({
      success: true,
      data: {
        fcm_configured: Boolean(creds),
        project_id: creds?.projectId || null,
        my_device_count: myDevices.length,
        my_devices: myDevices,
        web_push_configured: Boolean(vapid.publicKey),
        web_push_public_key: vapid.publicKey,
        my_web_sub_count: myWebSubs.length,
        my_web_subs: myWebSubs,
        push_prefs: pushPrefs,
      },
    });
  } catch (e: unknown) {
    return apiFail(e instanceof Error ? e.message : String(e), 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const caller = await requirePushCaller(req);
    if (caller instanceof NextResponse) return caller;

    const body = await req.json();
    const action = String(body?.action || "").toUpperCase();
    const supabaseAdmin = getSupabaseAdmin();

    // =========================================================================
    // 데스크톱 브라우저 Web Push 구독 등록 / 해제 / 테스트
    // =========================================================================
    if (action === "REGISTER_WEB_PUSH") {
      const sub = body?.subscription;
      const endpoint = String(sub?.endpoint || "").trim();
      const p256dh = String(sub?.keys?.p256dh || "").trim();
      const auth = String(sub?.keys?.auth || "").trim();
      if (!endpoint || !p256dh || !auth) {
        return apiFail("유효한 브라우저 푸시 구독 정보가 필요합니다.", 400);
      }
      const portal: "hq" | "academy" =
        body?.portal === "academy" || !caller.isHq ? "academy" : "hq";
      const res = await registerWebPushSubscription(supabaseAdmin, {
        memberId: caller.userId,
        memberName: caller.name,
        portal,
        endpoint,
        keys: { p256dh, auth },
        deviceLabel: String(body?.device_label || "Desktop Web"),
      });
      return NextResponse.json({
        success: true,
        data: { registered: true, my_web_sub_count: res.totalForMember },
      });
    }

    if (action === "UNREGISTER_WEB_PUSH") {
      const endpoint = String(body?.endpoint || "").trim();
      await unregisterWebPushSubscription(supabaseAdmin, {
        memberId: caller.userId,
        endpoint: endpoint || undefined,
      });
      return NextResponse.json({
        success: true,
        data: { unregistered: true },
      });
    }

    if (action === "TEST_WEB_PUSH") {
      const result = await sendWebPushToMembers(supabaseAdmin, {
        targetMemberIds: [caller.userId],
        title: "🔔 데스크톱 알림 연결 완료",
        body: `${caller.name} 님, 이제 다른 창에서 작업하거나 탭을 닫아두어도 새 메시지 알림이 우측 하단에 표시됩니다.`,
        eventType: "TEST_WEB_PUSH",
        tag: `logica-web-test-${Date.now()}`,
      });
      if (result.targetedBrowsers === 0) {
        return apiFail(
          "현재 계정에 등록된 데스크톱 브라우저 알림 구독이 없습니다. 먼저 알림을 허용해 주세요.",
          400
        );
      }
      return NextResponse.json({
        success: true,
        data: result,
      });
    }

    // =========================================================================
    // 기존 Android APK FCM 토큰 등록 / 해제 / 테스트
    // =========================================================================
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
      const messageId = String(body?.message_id || "").trim();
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

      const memberIds = (members || [])
        .filter((m: { instructor_id?: string }) => Boolean(m?.instructor_id))
        .map((m: { instructor_id?: string }) => String(m.instructor_id));

      // 비본부(학원) 발신자는 본인이 속한 대화방에만 알림 발송 가능
      if (!caller.isHq && !memberIds.includes(caller.userId)) {
        return apiFail("참여 중인 대화방이 아닙니다.", 403);
      }

      // 발신자 본인 및 현재 이 대화방을 화면에 띄워 두고 대화 중인 활성 참여자는 푸시 알림 제외!
      const recipientIds = memberIds.filter(
        (id: string) => id !== caller.userId && !activeViewerIds.has(id)
      );

      if (recipientIds.length === 0) {
        return NextResponse.json({
          success: true,
          data: { targetedDevices: 0, sentCount: 0, webPushSent: 0 },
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
          messageId,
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
