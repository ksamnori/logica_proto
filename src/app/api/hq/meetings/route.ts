// src/app/api/hq/meetings/route.ts
import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { FALLBACK_HQ_TENANT_ID } from "@/lib/hq/constants";
import { readCompanySettingsServer } from "@/lib/hq/companySettingsServer";
import {
  mutateHqKvPayload,
  readHqKvPayload,
  writeHqKvPayload,
} from "@/lib/hq/hqKvStoreServer";
import { isHqTenantName } from "@/lib/hq/messengerOrgFilter";
import {
  normalizePreMeetingColLayout,
  sanitizePreMeetingColumnsInput,
} from "@/lib/hq/preMeetingHelper";
import {
  getActiveViewerMemberIdsForRoom,
  sendHqPushToMembers,
} from "@/lib/hq/pushNotificationServer";
import {
  apiFail,
  extractBearerOrCookieToken,
  getSupabaseAdmin,
  requireHqCaller,
} from "@/lib/hq/serverAuth";
import type {
  HqMeetingAttendee,
  HqMeetingItem,
  HqMeetingRsvpStatus,
  HqPreMeetingDeptColumn,
  HqRankCode,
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

/**
 * 현재 시각 이후에 시작 예정인 '다가오는 일정 있는 미팅'인지 판별합니다.
 * - 이미 시작/종료 시각이 지난 과거 회의록이거나 '일정 없음' 상시 회의록이면 false
 */
function isUpcomingScheduledMeeting(
  meeting: Pick<HqMeetingItem, "has_schedule" | "start_at" | "end_at">,
  nowMs = Date.now()
): boolean {
  if (!meeting.has_schedule || !meeting.start_at) return false;
  const startMs = normalizeIsoMillis(meeting.start_at);
  if (startMs === null || startMs <= nowMs) return false;
  const endMs = normalizeIsoMillis(meeting.end_at);
  if (endMs !== null && endMs <= nowMs) return false;
  return true;
}

/**
 * 푸시 알림 및 타 지점(원장 등) 메신저 초대/일정변경 카드를 즉시 발송해야 하는 미팅인지 판별합니다.
 * - 지나간 회의(시작 시각 경과) 또는 일정 없는 회의록 수정·작성 시에는 절대 발송하지 않음
 * - KST 기준 7일 이내(D-Day ~ D-7) 예정된 미래 미팅에만 즉시 발송
 */
function shouldSendImmediateMeetingInviteAlert(
  meeting: Pick<HqMeetingItem, "has_schedule" | "start_at" | "end_at">,
  nowMs = Date.now()
): boolean {
  if (!isUpcomingScheduledMeeting(meeting, nowMs)) return false;
  const startMs = normalizeIsoMillis(meeting.start_at)!;
  const toKstMidnight = (ms: number) => {
    const kst = new Date(ms + 9 * 60 * 60 * 1000);
    return Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate());
  };
  const diffDays = Math.round(
    (toKstMidnight(startMs) - toKstMidnight(nowMs)) / 86_400_000
  );
  return diffDays >= 0 && diffDays <= 7;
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

interface MeetingCaller {
  userId: string;
  name: string;
  department: string;
  rankCode?: HqRankCode;
  rankLevel?: number;
  workspaceTenantId?: string;
  isExternalHq?: boolean;
  isHq: boolean;
  isHrManager: boolean;
  isHqAdmin: boolean;
}

function isCallerExecutiveOrAdmin(caller: MeetingCaller): boolean {
  return Boolean(
    caller.isHqAdmin ||
      caller.rankCode === "CEO" ||
      caller.rankCode === "SUPER_ADMIN" ||
      (caller.rankLevel ?? 0) >= 5
  );
}

/**
 * 회의록 본문(사전 안건·부서별 사전회의록·AI 요약 및 화자분리 대화록) 열람·작성 권한:
 * 일정 자체는 본부 내에 공유하되, 회의록 본문은 [주최자 + 참석 구성원 + 대표/최고관리자]만 접근 가능.
 */
function isCallerMeetingParticipantOrAdmin(
  meeting: HqMeetingItem,
  caller: MeetingCaller
): boolean {
  if (isCallerExecutiveOrAdmin(caller)) return true;
  const callerName = caller.name.trim();
  if (
    (meeting.organizer_id && String(meeting.organizer_id) === caller.userId) ||
    (meeting.organizer_name && meeting.organizer_name.trim() === callerName)
  ) {
    return true;
  }
  return (meeting.attendees || []).some(
    (a) =>
      (a.member_id && String(a.member_id) === caller.userId) ||
      (!a.member_id && a.name.trim() === callerName)
  );
}

function redactMeetingMinutesForCaller(
  meeting: HqMeetingItem,
  caller: MeetingCaller
): HqMeetingItem {
  const cols = Array.isArray(meeting.pre_meeting_columns)
    ? meeting.pre_meeting_columns
    : [];
  const totalPreCols = cols.length;
  const writtenPreCols = cols.filter((c) =>
    Boolean((c.content || "").trim())
  ).length;
  const hasSummary = Boolean((meeting.summary_notes || "").trim());
  const canViewMinutes = isCallerMeetingParticipantOrAdmin(meeting, caller);

  if (canViewMinutes) {
    return {
      ...meeting,
      minutes_restricted: false,
      has_summary_notes: hasSummary,
      pre_meeting_col_count: totalPreCols,
      pre_meeting_written_count: writtenPreCols,
    };
  }

  return {
    ...meeting,
    agenda: "",
    summary_notes: "",
    pre_meeting_columns: [],
    minutes_restricted: true,
    has_summary_notes: hasSummary,
    pre_meeting_col_count: totalPreCols,
    pre_meeting_written_count: writtenPreCols,
  };
}

function formatMeetingsForCaller(
  meetings: HqMeetingItem[],
  caller: MeetingCaller,
  scope = ""
): HqMeetingItem[] {
  const filtered =
    !caller.isHq || scope === "my_invited"
      ? meetings.filter((m) =>
          m.attendees.some(
            (a) =>
              (a.member_id && String(a.member_id) === caller.userId) ||
              (!a.member_id && a.name === caller.name)
          )
        )
      : meetings;

  return filtered.map((m) => redactMeetingMinutesForCaller(m, caller));
}

/**
 * 본부(HQ) 구성원은 전체 미팅 조회·생성·수정·삭제 허용.
 * 타 지점(학원) 구성원은 본인이 참석자로 초대된 미팅의 열람 및 참석 응답(RSVP)만 안전하게 허용.
 */
async function requireMeetingCaller(
  req: NextRequest
): Promise<MeetingCaller | NextResponse> {
  const hqRes = await requireHqCaller(req);
  if (!(hqRes instanceof NextResponse)) {
    return {
      userId: hqRes.userId,
      name: hqRes.name,
      department: hqRes.department,
      rankCode: hqRes.rankCode,
      rankLevel: hqRes.rankLevel,
      workspaceTenantId: hqRes.workspaceTenantId,
      isExternalHq: hqRes.isExternalHq,
      isHq: true,
      isHrManager: hqRes.isHrManager,
      isHqAdmin: hqRes.isHqAdmin,
    };
  }

  if (hqRes.status !== 403) return hqRes;

  const token = extractBearerOrCookieToken(req);
  if (!token) return hqRes;

  const supabaseAdmin = getSupabaseAdmin();
  const {
    data: { user },
    error: userErr,
  } = await supabaseAdmin.auth.getUser(token);
  if (userErr || !user) return hqRes;

  const [instRes, tenantRes] = await Promise.all([
    supabaseAdmin
      .from("instructor")
      .select("instructor_id, name, tenant_id, status")
      .eq("instructor_id", user.id)
      .maybeSingle(),
    supabaseAdmin.from("academy_tenant").select("*"),
  ]);

  const inst = instRes.data;
  if (!inst) return hqRes;
  const st = String(inst.status || "");
  if (st === "퇴사" || st === "퇴직" || st === "가입대기") return hqRes;

  const {
    bindHqRequestTenantContext,
    normalizeTenantRow,
    PRIMARY_COMPANY_GROUP_ID,
    PRIMARY_HQ_TENANT_ID,
  } = await import("@/lib/hq/tenantScopeServer");

  const tenantMap = new Map<string, ReturnType<typeof normalizeTenantRow>>();
  (tenantRes.data || []).forEach((t: any) => {
    const info = normalizeTenantRow(t);
    tenantMap.set(info.tenantId, info);
  });

  const myTid = inst.tenant_id ? String(inst.tenant_id) : "";
  const myTenantInfo = myTid ? tenantMap.get(myTid) : undefined;
  if (myTenantInfo?.isAnyHqWorkspace) {
    return hqRes;
  }

  const branchName = myTenantInfo?.name || "타 지점";
  const myGroupId = myTenantInfo?.companyGroupId || PRIMARY_COMPANY_GROUP_ID;
  const groupHq = Array.from(tenantMap.values()).find(
    (t) =>
      t.companyGroupId.toLowerCase() === myGroupId.toLowerCase() &&
      t.isAnyHqWorkspace
  );
  const targetWorkspaceTid =
    groupHq?.tenantId ||
    (myGroupId === PRIMARY_COMPANY_GROUP_ID ? PRIMARY_HQ_TENANT_ID : myGroupId);

  bindHqRequestTenantContext({
    workspaceTenantId: targetWorkspaceTid,
    companyGroupId: myGroupId,
    isExternalHq: Boolean(groupHq?.isExternalHq),
  });

  return {
    userId: user.id,
    name: String(inst.name || "선생님"),
    department: branchName,
    isHq: false,
    isHrManager: false,
    isHqAdmin: false,
  };
}

/**
 * 타 지점(학원) 참석자들에게 사내 메신저 1:1 대화방으로 인터랙티브 [회의 초대 카드] 발송
 */
async function sendBranchMeetingInviteCards(
  supabaseAdmin: SupabaseClient,
  params: {
    organizerId: string;
    organizerName: string;
    organizerDept: string;
    targetMemberIds: string[];
    meeting: HqMeetingItem;
    isRescheduled: boolean;
  }
): Promise<void> {
  try {
    if (!shouldSendImmediateMeetingInviteAlert(params.meeting)) return;
    const cleanIds = Array.from(
      new Set(
        params.targetMemberIds
          .map((x) => String(x || "").trim())
          .filter((x) => Boolean(x) && x !== params.organizerId)
      )
    );
    if (cleanIds.length === 0) return;

    const [{ data: instRows }, { data: tenantRows }] = await Promise.all([
      supabaseAdmin
        .from("instructor")
        .select("instructor_id, name, position, chat_position, tenant_id")
        .in("instructor_id", cleanIds),
      supabaseAdmin.from("academy_tenant").select("tenant_id, name, tenant_type"),
    ]);

    const hqTenantIds = new Set<string>([FALLBACK_HQ_TENANT_ID]);
    (tenantRows || []).forEach(
      (t: { tenant_id: string; name?: string; tenant_type?: string }) => {
        if (
          String(t.tenant_type || "").toUpperCase() === "HQ" ||
          isHqTenantName(t.name)
        ) {
          hqTenantIds.add(String(t.tenant_id));
        }
      }
    );

    // 타 지점(비본부) 참석자만 추출
    const branchTargets = (
      (instRows || []) as Array<{
        instructor_id: string;
        name?: string;
        position?: string;
        chat_position?: string;
        tenant_id?: string | null;
      }>
    ).filter(
      (r) => !r.tenant_id || !hqTenantIds.has(String(r.tenant_id))
    );
    if (branchTargets.length === 0) return;

    const cardPayload = {
      meetingId: params.meeting.id,
      title: params.meeting.title,
      startAt: params.meeting.start_at,
      endAt: params.meeting.end_at,
      locationOrUrl: params.meeting.location_or_url || "",
      agenda: params.meeting.agenda || "",
      organizerName: params.organizerName,
      organizerDept: params.organizerDept,
      isRescheduled: params.isRescheduled,
    };
    const encodedCard = `[MEETING_INVITE]${JSON.stringify(cardPayload)}`;
    const nowIso = new Date().toISOString();

    const { data: orgRoomRows } = await supabaseAdmin
      .from("internal_chat_member")
      .select("room_id")
      .eq("instructor_id", params.organizerId);
    const orgRoomIds = (orgRoomRows || []).map((r: { room_id: string }) =>
      String(r.room_id)
    );

    for (const target of branchTargets) {
      const targetId = String(target.instructor_id);
      let directRoomId = "";

      if (orgRoomIds.length > 0) {
        const { data: common } = await supabaseAdmin
          .from("internal_chat_member")
          .select("room_id, internal_chat_room!inner(room_type)")
          .eq("instructor_id", targetId)
          .in("room_id", orgRoomIds)
          .eq("internal_chat_room.room_type", "DIRECT")
          .limit(1);
        if (common && common.length > 0) {
          directRoomId = String((common[0] as { room_id: string }).room_id);
        }
      }

      if (!directRoomId) {
        const titleWithPos = `${target.name || "선생님"} ${
          target.chat_position || target.position || "님"
        }`;
        const { data: createdRoom } = await supabaseAdmin
          .from("internal_chat_room")
          .insert({
            room_type: "DIRECT",
            title: titleWithPos,
            created_by: params.organizerId,
          })
          .select()
          .maybeSingle();
        if (createdRoom?.room_id) {
          directRoomId = String(createdRoom.room_id);
          await supabaseAdmin.from("internal_chat_member").insert([
            {
              room_id: directRoomId,
              instructor_id: params.organizerId,
              is_active: true,
              last_read_at: nowIso,
            },
            {
              room_id: directRoomId,
              instructor_id: targetId,
              is_active: true,
            },
          ]);
        }
      } else {
        await supabaseAdmin
          .from("internal_chat_member")
          .update({ is_active: true })
          .eq("room_id", directRoomId)
          .in("instructor_id", [params.organizerId, targetId]);
      }

      if (!directRoomId) continue;

      const { data: insertedMsg } = await supabaseAdmin
        .from("internal_chat_message")
        .insert({
          room_id: directRoomId,
          sender_id: params.organizerId,
          content: encodedCard,
        })
        .select()
        .maybeSingle();

      const activeViewers = await getActiveViewerMemberIdsForRoom(
        supabaseAdmin,
        directRoomId
      );
      if (!activeViewers.has(targetId)) {
        void sendHqPushToMembers(supabaseAdmin, {
          targetMemberIds: [targetId],
          excludeMemberId: params.organizerId,
          title: params.isRescheduled
            ? `📅 [일정 변경] ${params.meeting.title}`
            : `📅 [회의 초대] ${params.meeting.title}`,
          body: `${params.organizerName}님이 회의 참석 요청 카드를 보냈습니다. 메신저에서 참석 여부를 선택해 주세요.`,
          data: {
            targetTab: "CHAT",
            roomId: directRoomId,
            roomName: params.organizerName,
            messageId: insertedMsg?.message_id
              ? String(insertedMsg.message_id)
              : "",
            eventType: "CHAT_MESSAGE",
          },
        });
      }
    }
  } catch (err) {
    console.warn("sendBranchMeetingInviteCards error:", err);
  }
}

export async function GET(req: NextRequest) {
  try {
    const caller = await requireMeetingCaller(req);
    if (caller instanceof NextResponse) return caller;

    const supabaseAdmin = getSupabaseAdmin();
    const payload = await readMeetingsPayload(supabaseAdmin);
    const scope = req.nextUrl.searchParams.get("scope") || "";

    const visibleMeetings = formatMeetingsForCaller(
      payload.meetings,
      caller,
      scope
    );

    return NextResponse.json({
      success: true,
      data: {
        meetings: visibleMeetings,
        callerId: caller.userId,
      },
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return apiFail(msg, 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const caller = await requireMeetingCaller(req);
    if (caller instanceof NextResponse) return caller;

    const body = await req.json();
    const action = String(body?.action || "SAVE").toUpperCase();
    if (!caller.isHq && action !== "RSVP") {
      return apiFail("본부 구성원만 미팅을 등록·수정할 수 있습니다.", 403);
    }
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
        if (!isCallerMeetingParticipantOrAdmin(prev, caller)) {
          return apiFail(
            "회의 주최자 및 참석 구성원만 회의록을 열람·수정할 수 있습니다.",
            403
          );
        }
        const canEditFull =
          prev.organizer_id === caller.userId ||
          prev.organizer_name === caller.name ||
          isCallerExecutiveOrAdmin(caller);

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
          const nextIsUpcoming = isUpcomingScheduledMeeting({
            has_schedule: hasSchedule,
            start_at: startAt,
            end_at: endAt,
          });

          const nextVersion =
            isScheduleChanged && nextIsUpcoming ? prevVersion + 1 : prevVersion;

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

          const hasPreDocField = typeof body?.use_pre_meeting_doc === "boolean";
          const nextUsePreDoc = hasPreDocField
            ? Boolean(body.use_pre_meeting_doc)
            : Boolean(prev.use_pre_meeting_doc);
          const nextPreLayout =
            body?.pre_meeting_col_layout !== undefined
              ? normalizePreMeetingColLayout(body.pre_meeting_col_layout)
              : prev.pre_meeting_col_layout ?? 0;
          const nextPreColumns = Array.isArray(body?.pre_meeting_columns)
            ? sanitizePreMeetingColumnsInput(
                body.pre_meeting_columns,
                prev.pre_meeting_columns,
                body?.overwrite_column_contents !== true
              )
            : prev.pre_meeting_columns;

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
            use_pre_meeting_doc: nextUsePreDoc,
            pre_meeting_col_layout: nextPreLayout,
            pre_meeting_columns: nextPreColumns,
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
          if (
            notifyIds.length > 0 &&
            shouldSendImmediateMeetingInviteAlert(payload.meetings[idx])
          ) {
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
            void sendBranchMeetingInviteCards(supabaseAdmin, {
              organizerId: caller.userId,
              organizerName: caller.name,
              organizerDept: caller.department,
              targetMemberIds: notifyIds,
              meeting: payload.meetings[idx],
              isRescheduled: isScheduleChanged,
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

        const usePreDoc = Boolean(body?.use_pre_meeting_doc);
        const preLayout = normalizePreMeetingColLayout(
          body?.pre_meeting_col_layout
        );
        const preColumns = Array.isArray(body?.pre_meeting_columns)
          ? sanitizePreMeetingColumnsInput(body.pre_meeting_columns, [], false)
          : undefined;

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
          use_pre_meeting_doc: usePreDoc,
          pre_meeting_col_layout: preLayout,
          pre_meeting_columns: preColumns,
          created_at: nowIso,
          updated_at: nowIso,
        };
        payload.meetings.unshift(created);

        const invitedIds: string[] = initialAttendees
          .map((a: HqMeetingAttendee) => String(a.member_id || "").trim())
          .filter(Boolean);
        if (
          invitedIds.length > 0 &&
          shouldSendImmediateMeetingInviteAlert(created)
        ) {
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
          void sendBranchMeetingInviteCards(supabaseAdmin, {
            organizerId: caller.userId,
            organizerName: caller.name,
            organizerDept: caller.department,
            targetMemberIds: invitedIds,
            meeting: created,
            isRescheduled: false,
          });
        }
      }

      await writeMeetingsPayload(supabaseAdmin, payload);
      return NextResponse.json({
        success: true,
        data: { meetings: formatMeetingsForCaller(payload.meetings, caller) },
      });
    }

    if (action === "RSVP") {
      const id = String(body?.id || "").trim();
      const rsvp = String(body?.rsvp || "ATTENDING") as HqMeetingRsvpStatus;
      if (!["ATTENDING", "MAYBE", "DECLINED"].includes(rsvp)) {
        return apiFail("올바르지 않은 참석 상태입니다.");
      }

      const rsvpOutcome = await mutateHqKvPayload<
        { meetings?: HqMeetingItem[] },
        | { ok: true; meetings: HqMeetingItem[]; target: HqMeetingItem }
        | { ok: false; error: string; status: number }
      >(
        supabaseAdmin,
        MEETINGS_SETTING_KEY,
        (raw) => {
          const list: HqMeetingItem[] = Array.isArray(raw?.meetings)
            ? [...raw!.meetings]
            : [];
          const idx = list.findIndex((m) => m.id === id);
          if (idx === -1) {
            return {
              nextPayload: { meetings: list },
              result: { ok: false, error: "미팅을 찾을 수 없습니다.", status: 404 },
              skipWrite: true,
            };
          }

          const target = list[idx];
          if (target.has_schedule && target.start_at) {
            const startMs = normalizeIsoMillis(target.start_at);
            if (startMs !== null && Date.now() >= startMs) {
              return {
                nextPayload: { meetings: list },
                result: {
                  ok: false,
                  error: "미팅 시작 시각이 지나 참석 여부를 수정할 수 없습니다.",
                  status: 400,
                },
                skipWrite: true,
              };
            }
          }

          const curVer = target.schedule_version || 1;
          const nextAttendees = [...target.attendees];
          const attIdx = nextAttendees.findIndex(
            (a) =>
              (a.member_id && String(a.member_id) === caller.userId) ||
              (!a.member_id && a.name === caller.name)
          );
          const isOrganizer =
            target.organizer_id === caller.userId ||
            target.organizer_name === caller.name;

          // 비참석자가 임의로 RSVP를 보내 참석자 명단에 편입·회의록 잠금을 우회하는 것을 차단
          if (attIdx === -1 && !isOrganizer && !isCallerExecutiveOrAdmin(caller)) {
            return {
              nextPayload: { meetings: list },
              result: {
                ok: false,
                error: "참석자로 지정된 미팅에만 응답할 수 있습니다.",
                status: 403,
              },
              skipWrite: true,
            };
          }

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

          const updatedMeeting: HqMeetingItem = {
            ...target,
            attendees: nextAttendees,
            updated_at: nowIso,
          };
          list[idx] = updatedMeeting;

          return {
            nextPayload: { meetings: list },
            result: { ok: true, meetings: list, target: updatedMeeting },
          };
        },
        { legacyStoragePath: MEETINGS_STORAGE_PATH }
      );

      if (!rsvpOutcome.ok) {
        return apiFail(rsvpOutcome.error, rsvpOutcome.status);
      }

      const { meetings: latestMeetings, target } = rsvpOutcome;

      if (target.organizer_id && target.organizer_id !== caller.userId) {
        const rsvpLabel =
          rsvp === "ATTENDING" ? "참석" : rsvp === "MAYBE" ? "미정" : "불참";
        void sendHqPushToMembers(supabaseAdmin, {
          targetMemberIds: [target.organizer_id],
          excludeMemberId: caller.userId,
          title: "📅 미팅 참석 응답 도착",
          body: `${caller.name}(${caller.department}): '${target.title}' → ${rsvpLabel}`,
          data: {
            targetTab: "MEETINGS",
            subView: "MEETINGS",
            meetingId: target.id,
            eventType: "MEETING_RSVP",
          },
        });
      }

      return NextResponse.json({
        success: true,
        data: { meetings: formatMeetingsForCaller(latestMeetings, caller) },
      });
    }

    // 부서별 다단 사전 회의록: 부서 단 구성·배치 변경 (기존 각 부서 작성 내용은 원자적 보존)
    if (action === "CONFIGURE_PRE_MEETING_COLUMNS") {
      const id = String(body?.id || "").trim();
      if (!id) return apiFail("미팅 ID가 필요합니다.");

      const outcome = await mutateHqKvPayload<
        { meetings?: HqMeetingItem[] },
        | { ok: true; meetings: HqMeetingItem[] }
        | { ok: false; error: string; status: number }
      >(
        supabaseAdmin,
        MEETINGS_SETTING_KEY,
        (raw) => {
          const list: HqMeetingItem[] = Array.isArray(raw?.meetings)
            ? [...raw!.meetings]
            : [];
          const idx = list.findIndex((m) => m.id === id);
          if (idx === -1) {
            return {
              nextPayload: { meetings: list },
              result: { ok: false, error: "미팅을 찾을 수 없습니다.", status: 404 },
              skipWrite: true,
            };
          }

          const target = list[idx];
          if (!isCallerMeetingParticipantOrAdmin(target, caller)) {
            return {
              nextPayload: { meetings: list },
              result: {
                ok: false,
                error: "회의 주최자 및 참석 구성원만 사전 회의록을 설정할 수 있습니다.",
                status: 403,
              },
              skipWrite: true,
            };
          }
          const canConfigure =
            target.organizer_id === caller.userId ||
            target.organizer_name === caller.name ||
            isCallerExecutiveOrAdmin(caller);

          if (!canConfigure) {
            return {
              nextPayload: { meetings: list },
              result: {
                ok: false,
                error: "회의 주최자 또는 관리자만 사전 회의록 부서 단을 설정할 수 있습니다.",
                status: 403,
              },
              skipWrite: true,
            };
          }

          const nextUse =
            typeof body?.use_pre_meeting_doc === "boolean"
              ? Boolean(body.use_pre_meeting_doc)
              : true;
          const nextLayout =
            body?.pre_meeting_col_layout !== undefined
              ? normalizePreMeetingColLayout(body.pre_meeting_col_layout)
              : target.pre_meeting_col_layout ?? 0;
          const nextCols = Array.isArray(body?.pre_meeting_columns)
            ? sanitizePreMeetingColumnsInput(
                body.pre_meeting_columns,
                target.pre_meeting_columns,
                true
              )
            : target.pre_meeting_columns || [];

          list[idx] = {
            ...target,
            use_pre_meeting_doc: nextUse,
            pre_meeting_col_layout: nextLayout,
            pre_meeting_columns: nextCols,
            updated_at: nowIso,
          };

          return {
            nextPayload: { meetings: list },
            result: { ok: true, meetings: list },
          };
        },
        { legacyStoragePath: MEETINGS_STORAGE_PATH }
      );

      if (!outcome.ok) return apiFail(outcome.error, outcome.status);
      return NextResponse.json({
        success: true,
        data: { meetings: formatMeetingsForCaller(outcome.meetings, caller) },
      });
    }

    // 부서별 다단 사전 회의록: 특정 부서 단 1개 원자적 단독 저장 (타 부서 팀장 동시 작성 충돌 원천 차단)
    if (action === "SAVE_PRE_MEETING_COLUMN") {
      const id = String(body?.id || "").trim();
      const deptId = String(body?.dept_id || "").trim();
      const deptName = String(body?.dept_name || "").trim();
      const content = typeof body?.content === "string" ? body.content : "";

      if (!id || (!deptId && !deptName)) {
        return apiFail("미팅 ID와 부서 단 정보가 필요합니다.");
      }

      // 호출자의 조직장(is_dept_head / org_assignments.is_leader / org_chart_nodes.leader_id) 여부 확인
      const [{ data: myProf }, settingsBundle] = await Promise.all([
        supabaseAdmin
          .from("hq_member_profile")
          .select("is_dept_head, profile_extra")
          .eq("instructor_id", caller.userId)
          .maybeSingle(),
        readCompanySettingsServer(supabaseAdmin, {
          tenantId: caller.workspaceTenantId,
          isExternalHq: caller.isExternalHq,
        }).catch(() => null),
      ]);

      const orgNodes =
        settingsBundle?.settings?.extra_settings?.org_chart_nodes || [];
      const profExtra = (myProf?.profile_extra || {}) as {
        org_assignments?: Array<{ org_name?: string; is_leader?: boolean }>;
      };

      const colOutcome = await mutateHqKvPayload<
        { meetings?: HqMeetingItem[] },
        | { ok: true; meetings: HqMeetingItem[] }
        | { ok: false; error: string; status: number }
      >(
        supabaseAdmin,
        MEETINGS_SETTING_KEY,
        (raw) => {
          const list: HqMeetingItem[] = Array.isArray(raw?.meetings)
            ? [...raw!.meetings]
            : [];
          const idx = list.findIndex((m) => m.id === id);
          if (idx === -1) {
            return {
              nextPayload: { meetings: list },
              result: { ok: false, error: "미팅을 찾을 수 없습니다.", status: 404 },
              skipWrite: true,
            };
          }

          const target = list[idx];
          if (!isCallerMeetingParticipantOrAdmin(target, caller)) {
            return {
              nextPayload: { meetings: list },
              result: {
                ok: false,
                error: "회의 참석 구성원만 사전 회의록을 작성할 수 있습니다.",
                status: 403,
              },
              skipWrite: true,
            };
          }
          const cols: HqPreMeetingDeptColumn[] = Array.isArray(
            target.pre_meeting_columns
          )
            ? [...target.pre_meeting_columns]
            : [];
          const colIdx = cols.findIndex(
            (c) =>
              (deptId && c.dept_id === deptId) ||
              (deptName && c.dept_name.trim() === deptName)
          );

          if (colIdx === -1) {
            return {
              nextPayload: { meetings: list },
              result: {
                ok: false,
                error: "해당 부서 단을 찾을 수 없습니다.",
                status: 404,
              },
              skipWrite: true,
            };
          }

          const col = cols[colIdx];
          const targetDept = col.dept_name.trim();
          const matchedNode = orgNodes.find(
            (n) => n.id === col.dept_id || n.name.trim() === targetDept
          );

          const isSuperOrOrganizer =
            caller.isHqAdmin ||
            caller.isHrManager ||
            (caller.rankLevel ?? 0) >= 5 ||
            caller.rankCode === "CEO" ||
            caller.rankCode === "SUPER_ADMIN" ||
            target.organizer_id === caller.userId ||
            target.organizer_name === caller.name;

          const isDesignatedWriter =
            (col.writer_member_id &&
              String(col.writer_member_id) === caller.userId) ||
            (!col.writer_member_id &&
              col.writer_member_name &&
              col.writer_member_name.trim() === caller.name);

          const isNodeExplicitLeader = Boolean(
            matchedNode?.leader_id &&
              String(matchedNode.leader_id) === caller.userId
          );

          const isAssignedOrgLeader = Boolean(
            (profExtra.org_assignments || []).some(
              (a) =>
                (a?.org_name || "").trim() === targetDept && Boolean(a?.is_leader)
            )
          );

          const isPrimaryDeptLeader =
            caller.department.trim() === targetDept &&
            (Boolean(myProf?.is_dept_head) ||
              caller.rankCode === "TEAM_LEAD" ||
              caller.rankCode === "DIRECTOR");

          if (
            !isSuperOrOrganizer &&
            !isDesignatedWriter &&
            !isNodeExplicitLeader &&
            !isAssignedOrgLeader &&
            !isPrimaryDeptLeader
          ) {
            return {
              nextPayload: { meetings: list },
              result: {
                ok: false,
                error: `[${targetDept}] 단은 해당 부서의 조직장(또는 지정 작성자·주최자)만 작성할 수 있습니다.`,
                status: 403,
              },
              skipWrite: true,
            };
          }

          cols[colIdx] = {
            ...col,
            content,
            updated_by_name: caller.name,
            updated_at: nowIso,
          };

          list[idx] = {
            ...target,
            use_pre_meeting_doc: true,
            pre_meeting_columns: cols,
            updated_at: nowIso,
          };

          return {
            nextPayload: { meetings: list },
            result: { ok: true, meetings: list },
          };
        },
        { legacyStoragePath: MEETINGS_STORAGE_PATH }
      );

      if (!colOutcome.ok) return apiFail(colOutcome.error, colOutcome.status);
      return NextResponse.json({
        success: true,
        data: {
          meetings: formatMeetingsForCaller(colOutcome.meetings, caller),
        },
      });
    }

    // 사전 회의록을 건드리지 않고 AI 회의록·결론(summary_notes)만 원자적으로 결합/수정
    if (action === "SAVE_SUMMARY_NOTES") {
      const id = String(body?.id || "").trim();
      const incomingNotes = String(body?.summary_notes ?? "").trim();
      const mode = String(body?.mode || "REPLACE").toUpperCase();
      const rawExtraAttendees: HqMeetingAttendee[] = Array.isArray(
        body?.add_attendees
      )
        ? body.add_attendees
            .map((a: Record<string, unknown>) => ({
              member_id: a?.member_id ? String(a.member_id) : undefined,
              name: String(a?.name || "").trim(),
              department: a?.department ? String(a.department) : undefined,
              rsvp: "ATTENDING" as HqMeetingRsvpStatus,
              responded: true,
              responded_at: nowIso,
            }))
            .filter((a: HqMeetingAttendee) => a.name.length > 0)
        : [];
      if (!id) return apiFail("미팅 ID가 필요합니다.");

      const sumOutcome = await mutateHqKvPayload<
        { meetings?: HqMeetingItem[] },
        | { ok: true; meetings: HqMeetingItem[] }
        | { ok: false; error: string; status: number }
      >(
        supabaseAdmin,
        MEETINGS_SETTING_KEY,
        (raw) => {
          const list: HqMeetingItem[] = Array.isArray(raw?.meetings)
            ? [...raw!.meetings]
            : [];
          const idx = list.findIndex((m) => m.id === id);
          if (idx === -1) {
            return {
              nextPayload: { meetings: list },
              result: { ok: false, error: "미팅을 찾을 수 없습니다.", status: 404 },
              skipWrite: true,
            };
          }
          const target = list[idx];
          if (!isCallerMeetingParticipantOrAdmin(target, caller)) {
            return {
              nextPayload: { meetings: list },
              result: {
                ok: false,
                error: "회의 주최자 및 참석 구성원만 회의록을 작성·수정할 수 있습니다.",
                status: 403,
              },
              skipWrite: true,
            };
          }
          const nextSummary =
            mode === "APPEND"
              ? [target.summary_notes?.trim(), incomingNotes]
                  .filter(Boolean)
                  .join("\n\n────────────────────\n\n")
              : incomingNotes;

          const mergedAttendees = [...(target.attendees || [])];
          for (const extra of rawExtraAttendees) {
            const exists = mergedAttendees.some(
              (p) =>
                (extra.member_id && p.member_id === extra.member_id) ||
                p.name.trim() === extra.name.trim()
            );
            if (!exists) {
              mergedAttendees.push({
                ...extra,
                acknowledged_schedule_version: target.schedule_version || 1,
              });
            }
          }

          list[idx] = {
            ...target,
            attendees: mergedAttendees,
            summary_notes: nextSummary,
            updated_at: nowIso,
          };
          return {
            nextPayload: { meetings: list },
            result: { ok: true, meetings: list },
          };
        },
        { legacyStoragePath: MEETINGS_STORAGE_PATH }
      );

      if (!sumOutcome.ok) return apiFail(sumOutcome.error, sumOutcome.status);
      return NextResponse.json({
        success: true,
        data: {
          meetings: formatMeetingsForCaller(sumOutcome.meetings, caller),
        },
      });
    }

    if (action === "DELETE") {
      const id = String(body?.id || "").trim();
      const target = payload.meetings.find((m) => m.id === id);
      if (!target) return apiFail("삭제할 미팅을 찾을 수 없습니다.", 404);

      const canDelete =
        target.organizer_id === caller.userId ||
        target.organizer_name === caller.name ||
        isCallerExecutiveOrAdmin(caller);
      if (!canDelete) {
        return apiFail("미팅 주최자 또는 관리자만 삭제할 수 있습니다.", 403);
      }

      payload.meetings = payload.meetings.filter((m) => m.id !== id);
      await writeMeetingsPayload(supabaseAdmin, payload);
      return NextResponse.json({
        success: true,
        data: { meetings: formatMeetingsForCaller(payload.meetings, caller) },
      });
    }

    return apiFail("지원하지 않는 미팅 요청입니다.");
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return apiFail(msg, 500);
  }
}
