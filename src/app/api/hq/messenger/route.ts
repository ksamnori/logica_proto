// src/app/api/hq/messenger/route.ts
import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readHqKvPayload, writeHqKvPayload } from "@/lib/hq/hqKvStoreServer";
import { apiFail, getSupabaseAdmin, requireHqCaller } from "@/lib/hq/serverAuth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CHAT_PINS_SETTING_KEY = "HQ_CHAT_ROOM_PINS";
const CHAT_PINS_STORAGE_PATH = "hq_system_config/chat_room_pins.json";

interface StoredChatPinsPayload {
  pinsByRoom: Record<string, string>;
}

async function readPinsPayload(
  supabaseAdmin: SupabaseClient
): Promise<StoredChatPinsPayload> {
  const raw = await readHqKvPayload<{ pinsByRoom?: Record<string, string> }>(
    supabaseAdmin,
    CHAT_PINS_SETTING_KEY,
    CHAT_PINS_STORAGE_PATH
  );
  if (!raw || !raw.pinsByRoom || typeof raw.pinsByRoom !== "object") {
    return { pinsByRoom: {} };
  }
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw.pinsByRoom)) {
    if (k && typeof v === "string" && v.trim()) {
      clean[k] = v.trim();
    }
  }
  return { pinsByRoom: clean };
}

export async function GET(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    const supabaseAdmin = getSupabaseAdmin();
    const store = await readPinsPayload(supabaseAdmin);

    return NextResponse.json({
      success: true,
      data: { pinsByRoom: store.pinsByRoom },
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

    if (action === "SET_PIN") {
      const roomId = String(body?.room_id || "").trim();
      const text = String(body?.text || "").trim();
      if (!roomId) {
        return apiFail("대화방 ID가 필요합니다.", 400);
      }

      const store = await readPinsPayload(supabaseAdmin);
      const nextPins = { ...store.pinsByRoom };
      if (text) {
        nextPins[roomId] = text.slice(0, 500);
      } else {
        delete nextPins[roomId];
      }

      await writeHqKvPayload(
        supabaseAdmin,
        CHAT_PINS_SETTING_KEY,
        { pinsByRoom: nextPins },
        CHAT_PINS_STORAGE_PATH
      );

      return NextResponse.json({
        success: true,
        data: {
          room_id: roomId,
          text: nextPins[roomId] || "",
          pinsByRoom: nextPins,
        },
      });
    }

    if (action === "RENAME_ROOM") {
      const roomId = String(body?.room_id || "").trim();
      const nextTitle = String(body?.title || "").trim();
      if (!roomId) {
        return apiFail("대화방 ID가 필요합니다.", 400);
      }
      if (!nextTitle) {
        return apiFail("변경할 채팅방 이름을 입력해 주세요.", 400);
      }

      const { data: memberRow } = await supabaseAdmin
        .from("internal_chat_member")
        .select("instructor_id")
        .eq("room_id", roomId)
        .eq("instructor_id", caller.userId)
        .maybeSingle();

      if (!memberRow && !caller.isHqAdmin && !caller.isDevSuperAdmin) {
        return apiFail("채팅방 참여자만 이름을 변경할 수 있습니다.", 403);
      }

      const { error: upErr } = await supabaseAdmin
        .from("internal_chat_room")
        .update({ title: nextTitle.slice(0, 80) })
        .eq("room_id", roomId);

      if (upErr) {
        return apiFail(`채팅방 이름 변경 실패: ${upErr.message}`, 500);
      }

      await supabaseAdmin
        .from("internal_chat_member")
        .update({ custom_title: null })
        .eq("room_id", roomId)
        .then(
          () => {},
          () => {}
        );

      return NextResponse.json({
        success: true,
        data: { room_id: roomId, title: nextTitle.slice(0, 80) },
      });
    }

    return apiFail("지원하지 않는 메신저 명령입니다.", 400);
  } catch (e: unknown) {
    return apiFail(e instanceof Error ? e.message : String(e), 500);
  }
}
