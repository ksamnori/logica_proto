// src/app/api/hq/meetings/route.ts
import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readHqKvPayload, writeHqKvPayload } from "@/lib/hq/hqKvStoreServer";
import { sendHqPushToMembers } from "@/lib/hq/pushNotificationServer";
import {
  apiFail,
  getSupabaseAdmin,
  requireHqCaller,
} from "@/lib/hq/serverAuth";
import type {
  HqMeetingAttendee,
  HqMeetingItem,
  HqMeetingRsvpStatus,
} from "@/lib/hq/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MEETINGS_SETTING_KEY = "HQ_MEETINGS";
const MEETINGS_STORAGE_PATH = "hq_system_config/meetings.json";

interface StoredMeetingsPayload {
  meetings: HqMeetingItem[];
}

function normalizeIsoMillis(iso?: string | null): number | null {
  if (!iso) return null;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? null : ms;
}

async function readMeetingsPayload(
  supabaseAdmin: SupabaseClient
): Promise<StoredMeetingsPayload> {
  const raw = await readHqKvPayload<{ meetings?: HqMeetingItem[] }>(
    supabaseAdmin,
    MEETINGS_SETTING_KEY,
    MEETINGS_STORAGE_PATH
  ).catch(() => null);

  return {
    meetings: Array.isArray(raw?.meetings) ? raw.meetings : [],
  };
}

async function writeMeetingsPayload(
  supabaseAdmin: SupabaseClient,
  payload: StoredMeetingsPayload
): Promise<void> {
  await writeHqKvPayload(
    supabaseAdmin,
    MEETINGS_SETTING_KEY,
    payload,
    MEETINGS_STORAGE_PATH
  );
}

export async function GET(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    const supabaseAdmin = getSupabaseAdmin();
    const payload = await readMeetingsPayload(supabaseAdmin);

    return NextResponse.json({
      success: true,
      data: {
        meetings: payload.meetings,
      },
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return apiFail(msg, 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    const body = await req.json();
    const action = String(body?.action || "SAVE").toUpperCase();
    const supabaseAdmin = getSupabaseAdmin();
    const payload = await readMeetingsPayload(supabaseAdmin);
    const nowIso = new Date().toISOString();

    if (action === "SAVE") {
      const id = String(body?.id || "").trim();
      const title = String(body?.title || "").trim();
      if (!title) return apiFail("미팅 제목을 입력해 주세요.");

      const hasSchedule = body?.has_schedule !== false;
      const rawStartAt = hasSchedule ? String(body?.start_at || "").trim() : "";
      const rawEndAt = hasSchedule ? String(body?.end_at || "").trim() : "";

      if (hasSchedule) {
        if (!rawStartAt || Number.isNaN(new Date(rawStartAt).getTime())) {
          return apiFail("미팅 시작 일시를 올바르게 선택해 주세요.");
        }
        if (rawEndAt && Number.isNaN(new Date(rawEndAt).getTime())) {
          return apiFail("미팅 종료 일시를 올바르게 선택해 주세요.");
        }
      }

      const startAt = hasSchedule ? rawStartAt || null : null;
      const endAt = hasSchedule ? rawEndAt || null : null;
      const locationOrUrl = String(body?.location_or_url || "").trim();
      const agenda = String(body?.agenda || "").trim();
      const summaryNotes = String(body?.summary_notes || "").trim();

      const rawAttendees: HqMeetingAttendee[] = Array.isArray(body?.attendees)
        ? body.attendees
            .map((a: Record<string, unknown>) => ({
              member_id: a?.member_id ? String(a.member_id) : undefined,
              name: String(a?.name || "").trim(),
              department: a?.department ? String(a.department) : undefined,
              rsvp: (["ATTENDING", "MAYBE", "DECLINED"].includes(
                String(a?.rsvp || "")
              )
                ? String(a.rsvp)
                : "ATTENDING") as HqMeetingRsvpStatus,
              responded:
                typeof a?.responded === "boolean" ? a.responded : undefined,
              responded_at: a?.responded_at
                ? String(a.responded_at)
                : undefined,
              acknowledged_schedule_version:
                typeof a?.acknowledged_schedule_version === "number"
                  ? a.acknowledged_schedule_version
                  : undefined,
            }))
            .filter((a: HqMeetingAttendee) => a.name.length > 0)
        : [];

      // 참석자가 한 명도 선택되지 않았으면 주최자를 기본 참석자로 포함
      if (rawAttendees.length === 0) {
        rawAttendees.push({
          member_id: caller.userId,
          name: caller.name,
          department: caller.department,
          rsvp: "ATTENDING",
          responded: true,
          responded_at: nowIso,
          acknowledged_schedule_version: 1,
        });
      }

      if (id) {
        const idx = payload.meetings.findIndex((m) => m.id === id);
        if (idx === -1) return apiFail("수정할 미팅을 찾을 수 없습니다.", 404);
        const prev = payload.meetings[idx];
        const canEditFull =
          prev.organizer_id === caller.userId ||
          prev.organizer_name === caller.name ||
          caller.isHrManager ||
          caller.isHqAdmin;

        if (!canEditFull) {
          // 일반 참석자는 회의록 요약만 업데이트 가능
          payload.meetings[idx] = {
            ...prev,
            summary_notes: summaryNotes,
            updated_at: nowIso,
          };
        } else {
          const prevVersion = prev.schedule_version || 1;
          const isScheduleChanged =
            Boolean(prev.has_schedule) !== Boolean(hasSchedule) ||
            normalizeIsoMillis(prev.start_at) !== normalizeIsoMillis(startAt) ||
            normalizeIsoMillis(prev.end_at) !== normalizeIsoMillis(endAt);

          const nextVersion = isScheduleChanged ? prevVersion + 1 : prevVersion;

          const mergedAttendees: HqMeetingAttendee[] = rawAttendees.map((att) => {
            const isCaller =
              att.member_id === caller.userId || att.name === caller.name;
            const prevAtt = prev.attendees.find(
              (p) =>
                (att.member_id && p.member_id === att.member_id) ||
                p.name === att.name
            );

            if (prevAtt) {
              return {
                ...att,
                rsvp: prevAtt.rsvp,
                responded: isCaller ? true : Boolean(prevAtt.responded),
                responded_at:
                  prevAtt.responded_at || (isCaller ? nowIso : undefined),
                acknowledged_schedule_version: isCaller
                  ? nextVersion
                  : prevAtt.acknowledged_schedule_version ?? 0,
              };
            }

            return {
              ...att,
              rsvp: isCaller ? "ATTENDING" : "ATTENDING",
              responded: isCaller,
              responded_at: isCaller ? nowIso : undefined,
              acknowledged_schedule_version: isCaller ? nextVersion : 0,
            };
          });

          payload.meetings[idx] = {
            ...prev,
            title,
            has_schedule: hasSchedule,
            start_at: startAt,
            end_at: endAt,
            prev_start_at: isScheduleChanged ? prev.start_at : prev.prev_start_at,
            prev_end_at: isScheduleChanged ? prev.end_at : prev.prev_end_at,
            schedule_version: nextVersion,
            schedule_changed_at: isScheduleChanged
              ? nowIso
              : prev.schedule_changed_at ?? null,
            location_or_url: locationOrUrl,
            attendees: mergedAttendees,
            agenda,
            summary_notes: summaryNotes,
            updated_at: nowIso,
          };

          const prevIds = new Set(
            (prev.attendees || [])
              .map((a: HqMeetingAttendee) => String(a.member_id || "").trim())
              .filter(Boolean)
          );
          const notifyIds: string[] = mergedAttendees
            .map((a: HqMeetingAttendee) => String(a.member_id || "").trim())
            .filter(
              (id: string) => Boolean(id) && (isScheduleChanged || !prevIds.has(id))
            );
          if (notifyIds.length > 0) {
            void sendHqPushToMembers(supabaseAdmin, {
              targetMemberIds: notifyIds,
              excludeMemberId: caller.userId,
              title: isScheduleChanged
                ? "📅 미팅 일정 변경 알림"
                : "📅 새 미팅 참석 요청",
              body: `${caller.name}: ${title}`,
              data: {
                targetTab: "MEETINGS",
                subView: "MEETINGS",
                meetingId: prev.id,
                eventType: isScheduleChanged
                  ? "MEETING_RESCHEDULED"
                  : "MEETING_INVITED",
              },
            });
          }
        }
      } else {
        const initialAttendees: HqMeetingAttendee[] = rawAttendees.map((att) => {
          const isCaller =
            att.member_id === caller.userId || att.name === caller.name;
          return {
            ...att,
            rsvp: "ATTENDING",
            responded: isCaller,
            responded_at: isCaller ? nowIso : undefined,
            acknowledged_schedule_version: isCaller ? 1 : 0,
          };
        });

        const created: HqMeetingItem = {
          id: `mtg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          title,
          has_schedule: hasSchedule,
          start_at: startAt,
          end_at: endAt,
          schedule_version: 1,
          schedule_changed_at: null,
          location_or_url: locationOrUrl,
          organizer_id: caller.userId,
          organizer_name: caller.name,
          organizer_dept: caller.department,
          attendees: initialAttendees,
          agenda,
          summary_notes: summaryNotes,
          created_at: nowIso,
          updated_at: nowIso,
        };
        payload.meetings.unshift(created);

        const invitedIds: string[] = initialAttendees
          .map((a: HqMeetingAttendee) => String(a.member_id || "").trim())
          .filter(Boolean);
        if (invitedIds.length > 0) {
          void sendHqPushToMembers(supabaseAdmin, {
            targetMemberIds: invitedIds,
            excludeMemberId: caller.userId,
            title: "📅 새 미팅 초대",
            body: `${caller.name}: ${title}`,
            data: {
              targetTab: "MEETINGS",
              subView: "MEETINGS",
              meetingId: created.id,
              eventType: "MEETING_CREATED",
            },
          });
        }
      }

      await writeMeetingsPayload(supabaseAdmin, payload);
      return NextResponse.json({
        success: true,
        data: { meetings: payload.meetings },
      });
    }

    if (action === "RSVP") {
      const id = String(body?.id || "").trim();
      const rsvp = String(body?.rsvp || "ATTENDING") as HqMeetingRsvpStatus;
      if (!["ATTENDING", "MAYBE", "DECLINED"].includes(rsvp)) {
        return apiFail("올바르지 않은 참석 상태입니다.");
      }

      const idx = payload.meetings.findIndex((m) => m.id === id);
      if (idx === -1) return apiFail("미팅을 찾을 수 없습니다.", 404);

      const target = payload.meetings[idx];
      if (target.has_schedule && target.start_at) {
        const startMs = normalizeIsoMillis(target.start_at);
        if (startMs !== null && Date.now() >= startMs) {
          return apiFail(
            "미팅 시작 시각이 지나 참석 여부를 수정할 수 없습니다.",
            400
          );
        }
      }

      const curVer = target.schedule_version || 1;
      const nextAttendees = [...target.attendees];
      const attIdx = nextAttendees.findIndex(
        (a) => a.member_id === caller.userId || a.name === caller.name
      );
      if (attIdx >= 0) {
        nextAttendees[attIdx] = {
          ...nextAttendees[attIdx],
          rsvp,
          responded: true,
          responded_at: nowIso,
          acknowledged_schedule_version: curVer,
        };
      } else {
        nextAttendees.push({
          member_id: caller.userId,
          name: caller.name,
          department: caller.department,
          rsvp,
          responded: true,
          responded_at: nowIso,
          acknowledged_schedule_version: curVer,
        });
      }

      payload.meetings[idx] = {
        ...target,
        attendees: nextAttendees,
        updated_at: nowIso,
      };
      await writeMeetingsPayload(supabaseAdmin, payload);
      return NextResponse.json({
        success: true,
        data: { meetings: payload.meetings },
      });
    }

    if (action === "DELETE") {
      const id = String(body?.id || "").trim();
      const target = payload.meetings.find((m) => m.id === id);
      if (!target) return apiFail("삭제할 미팅을 찾을 수 없습니다.", 404);

      const canDelete =
        target.organizer_id === caller.userId ||
        target.organizer_name === caller.name ||
        caller.isHrManager ||
        caller.isHqAdmin;
      if (!canDelete) {
        return apiFail("미팅 주최자 또는 관리자만 삭제할 수 있습니다.", 403);
      }

      payload.meetings = payload.meetings.filter((m) => m.id !== id);
      await writeMeetingsPayload(supabaseAdmin, payload);
      return NextResponse.json({
        success: true,
        data: { meetings: payload.meetings },
      });
    }

    return apiFail("지원하지 않는 미팅 요청입니다.");
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return apiFail(msg, 500);
  }
}
