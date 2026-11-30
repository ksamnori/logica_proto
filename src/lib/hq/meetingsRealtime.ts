// src/lib/hq/meetingsRealtime.ts
"use client";

import type { RealtimeChannel } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";

const CHANNEL_NAME = "hq-meetings-live-v1";

interface GlobalMeetingsChannelState {
  channel: RealtimeChannel | null;
  subscribed: boolean;
  listeners: Set<() => void>;
}

function getChannelState(): GlobalMeetingsChannelState {
  const target = (
    typeof window !== "undefined" ? window : globalThis
  ) as unknown as {
    _hqMeetingsLiveState?: GlobalMeetingsChannelState;
  };
  if (!target._hqMeetingsLiveState) {
    target._hqMeetingsLiveState = {
      channel: null,
      subscribed: false,
      listeners: new Set(),
    };
  }
  return target._hqMeetingsLiveState;
}

function ensureChannel(): GlobalMeetingsChannelState {
  const state = getChannelState();
  if (typeof window === "undefined") return state;

  if (!state.channel) {
    const ch = supabase.channel(CHANNEL_NAME, {
      config: {
        broadcast: { self: false },
      },
    });
    ch.on("broadcast", { event: "meetings-mutated" }, () => {
      state.listeners.forEach((fn) => {
        try {
          fn();
        } catch {
          // ignore listener error
        }
      });
    });
    ch.subscribe((status) => {
      state.subscribed = status === "SUBSCRIBED";
    });
    state.channel = ch;
  }

  return state;
}

/**
 * 다른 브라우저/구성원이 미팅을 생성·일정변경·삭제·참석응답했을 때 실시간 수신합니다.
 */
export function subscribeHqMeetingsBroadcast(onMutated: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const state = ensureChannel();
  state.listeners.add(onMutated);
  return () => {
    state.listeners.delete(onMutated);
  };
}

/**
 * 미팅 저장·일정변경·삭제·RSVP 변경 직후 호출하여
 * 1) 현재 브라우저 탭 내 컴포넌트 동기화 이벤트 발송
 * 2) 다른 접속 구성원 브라우저로 WebSocket 즉시 브로드캐스트 발송
 */
export function notifyHqMeetingsMutated(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("hq:meetings-updated"));

  const state = ensureChannel();
  if (state.channel) {
    state.channel
      .send({
        type: "broadcast",
        event: "meetings-mutated",
        payload: { ts: Date.now() },
      })
      .catch(() => {});
  }
}
