// src/app/api/hq/calendar/route.ts
import { NextRequest, NextResponse } from "next/server";
import { google } from "googleapis";
import { ATTENDANCE_MODES, FALLBACK_HQ_TENANT_ID } from "@/lib/hq/constants";
import { readHqKvPayload } from "@/lib/hq/hqKvStoreServer";
import { buildKoreanLunarWindowIndex } from "@/lib/hq/lunarCalendar";
import {
  getMergedIntegrationSettings,
  resolveHqCalendarId,
} from "@/lib/hq/integrationServer";
import {
  apiFail,
  getSupabaseAdmin,
  isMissingHqTableError,
  requireHqCaller,
} from "@/lib/hq/serverAuth";
import { selectHqRowsByTenant } from "@/lib/hq/tenantScopeServer";
import type { HqMeetingItem, HqWorkMode } from "@/lib/hq/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export type HqCalendarCategory =
  | "GOOGLE"
  | "LEAVE"
  | "REMOTE"
  | "MEETING"
  | "PUBLISHING"
  | "HOLIDAY"
  | "BIRTHDAY";

export interface HqCalendarEventItem {
  id: string;
  category: HqCalendarCategory;
  title: string;
  subtitle?: string;
  description?: string;
  startDate: string; // YYYY-MM-DD (inclusive)
  endDate: string; // YYYY-MM-DD (inclusive)
  timeLabel?: string;
  isMultiDay: boolean;
  statusLabel?: string;
  linkPath?: string;
  externalUrl?: string | null;
}

const MEETINGS_SETTING_KEY = "HQ_MEETINGS";
const MEETINGS_STORAGE_PATH = "hq_system_config/meetings.json";

function getGoogleCalendarClientOrNull() {
  const clientEmail = (process.env.GOOGLE_CLIENT_EMAIL || "").trim();
  const privateKey = (process.env.GOOGLE_PRIVATE_KEY || "").replace(
    /\\n/g,
    "\n"
  );
  if (!clientEmail || !privateKey) return null;
  const auth = new google.auth.JWT({
    email: clientEmail,
    key: privateKey,
    scopes: ["https://www.googleapis.com/auth/calendar"],
  });
  return google.calendar({ version: "v3", auth });
}

function toKstYmd(isoOrDate: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoOrDate)) return isoOrDate;
  const dt = new Date(isoOrDate);
  if (Number.isNaN(dt.getTime())) return isoOrDate.slice(0, 10);
  const kst = new Date(dt.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10);
}

function formatKstHm(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  const kst = new Date(dt.getTime() + 9 * 60 * 60 * 1000);
  const h24 = kst.getUTCHours();
  const m = String(kst.getUTCMinutes()).padStart(2, "0");
  const ampm = h24 >= 12 ? "오후" : "오전";
  const h12 = h24 % 12 || 12;
  return `${ampm} ${h12}:${m}`;
}

function addDaysYmd(ymd: string, delta: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y || 2026, (m || 1) - 1, (d || 1) + delta));
  return dt.toISOString().slice(0, 10);
}

function diffDaysInclusive(startYmd: string, endYmd: string): number {
  const [sy, sm, sd] = startYmd.split("-").map(Number);
  const [ey, em, ed] = endYmd.split("-").map(Number);
  const sMs = Date.UTC(sy || 2026, (sm || 1) - 1, sd || 1);
  const eMs = Date.UTC(ey || 2026, (em || 1) - 1, ed || 1);
  return Math.max(1, Math.round((eMs - sMs) / (24 * 60 * 60 * 1000)) + 1);
}

function isMergeableLeaveEvent(ev: HqCalendarEventItem): boolean {
  if (ev.category === "LEAVE") return true;
  if (
    ev.category === "GOOGLE" &&
    /(연차|반반차|반차|휴가)/.test(ev.title || "")
  ) {
    return true;
  }
  return false;
}

/**
 * 같은 구성원이 연속된 날짜에 등록한 동일 유형의 연차·휴가 일정을
 * 하나의 연속 기간(일렬 버블) 이벤트로 병합합니다.
 * 예: 12/28~12/31에 각각 등록된 '최수연 연차' 4건 -> 12/28~12/31 1건(isMultiDay: true)
 */
function mergeConsecutiveLeaveEvents(
  items: HqCalendarEventItem[]
): HqCalendarEventItem[] {
  const passthrough: HqCalendarEventItem[] = [];
  const leaveBuckets = new Map<string, HqCalendarEventItem[]>();

  for (const ev of items) {
    if (!isMergeableLeaveEvent(ev)) {
      passthrough.push(ev);
      continue;
    }
    const normTitle = (ev.title || "").replace(/\s+/g, " ").trim();
    const key = `${ev.category}::${ev.statusLabel || ""}::${normTitle}`;
    const list = leaveBuckets.get(key) || [];
    list.push({ ...ev, title: normTitle });
    leaveBuckets.set(key, list);
  }

  const mergedLeaves: HqCalendarEventItem[] = [];

  leaveBuckets.forEach((list) => {
    list.sort((a, b) => {
      if (a.startDate !== b.startDate) {
        return a.startDate.localeCompare(b.startDate);
      }
      return a.endDate.localeCompare(b.endDate);
    });

    let cur: HqCalendarEventItem | null = null;
    let mergedCount = 1;

    const flush = () => {
      if (!cur) return;
      if (mergedCount > 1) {
        const spanDays = diffDaysInclusive(cur.startDate, cur.endDate);
        const updatedSubtitle =
          cur.category === "LEAVE" && cur.subtitle
            ? cur.subtitle.includes("일)")
              ? cur.subtitle.replace(/\([^)]*일\)/, `(${spanDays}일)`)
              : `${cur.subtitle} (${spanDays}일)`
            : cur.subtitle;
        mergedLeaves.push({
          ...cur,
          subtitle: updatedSubtitle,
          isMultiDay: cur.endDate > cur.startDate,
        });
      } else {
        mergedLeaves.push(cur);
      }
    };

    for (const ev of list) {
      if (!cur) {
        cur = { ...ev };
        mergedCount = 1;
        continue;
      }

      const nextAdjacent = addDaysYmd(cur.endDate, 1);
      if (ev.startDate <= nextAdjacent) {
        const nextEnd: string =
          ev.endDate > cur.endDate ? ev.endDate : cur.endDate;
        cur = {
          ...cur,
          endDate: nextEnd,
          isMultiDay: nextEnd > cur.startDate,
        };
        mergedCount += 1;
      } else {
        flush();
        cur = { ...ev };
        mergedCount = 1;
      }
    }
    flush();
  });

  return [...passthrough, ...mergedLeaves];
}

export async function GET(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    const kstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
    const defaultYear = kstNow.getUTCFullYear();
    const defaultMonth = kstNow.getUTCMonth() + 1;

    const year =
      Number(req.nextUrl.searchParams.get("year")) || defaultYear;
    const month =
      Number(req.nextUrl.searchParams.get("month")) || defaultMonth;

    // 조회 월 기준 -1개월 1일 ~ +2개월 말일 범위 조회 (월 경계 걸침 및 다가오는 일정 지원)
    const winStartDt = new Date(Date.UTC(year, month - 2, 1));
    const winEndDt = new Date(Date.UTC(year, month + 2, 0));
    const windowStart = winStartDt.toISOString().slice(0, 10);
    const windowEnd = winEndDt.toISOString().slice(0, 10);

    const supabaseAdmin = getSupabaseAdmin();
    const tid = caller.workspaceTenantId;
    const { integrations, holidaysByYear } =
      await getMergedIntegrationSettings(supabaseAdmin, tid);

    const gcalCfg = integrations.google_calendar;
    const customCalId = (gcalCfg.calendar_id || "").trim();
    const envCalId = (process.env.TARGET_CALENDAR_ID || "").trim();
    // 본부 캘린더(01000math@gmail.com 등) 우선 — 외부 분양 기업은 자체 등록한 캘린더만 허용
    const targetCalId = resolveHqCalendarId(customCalId, tid);
    const isAcademySharedCalendar = Boolean(envCalId) && targetCalId === envCalId;
    const usingSavedHqCalendar =
      Boolean(customCalId) && customCalId === targetCalId;
    const hqPrefix = (gcalCfg.event_prefix || "[HQ]").trim();

    let googleConnected = false;
    let googleError: string | null = null;
    const googleEvents: HqCalendarEventItem[] = [];

    const gcalClient = targetCalId ? getGoogleCalendarClientOrNull() : null;
    if (gcalClient && targetCalId) {
      try {
        const res = await gcalClient.events.list({
          calendarId: targetCalId,
          timeMin: `${windowStart}T00:00:00+09:00`,
          timeMax: `${windowEnd}T23:59:59+09:00`,
          maxResults: 350,
          singleEvents: true,
          orderBy: "startTime",
        });
        googleConnected = true;
        for (const ev of res.data.items || []) {
          const summary = String(ev.summary || "").trim();
          // HQ 자동 동기화 항목([HQ])은 본부 내부 데이터에서 더 상세히 보여주므로 중복 제외
          if (hqPrefix && summary.startsWith(hqPrefix)) continue;
          // 학원 공용 캘린더를 보는 경우에만 학원 자동 로그([Logica]) 제외
          if (isAcademySharedCalendar && summary.startsWith("[Logica]")) continue;

          const rawStart = ev.start?.dateTime || ev.start?.date || "";
          const rawEnd = ev.end?.dateTime || ev.end?.date || rawStart;
          if (!rawStart) continue;

          const startDate = toKstYmd(rawStart);
          let endDate = toKstYmd(rawEnd);
          let timeLabel = "종일";

          if (ev.start?.dateTime && ev.end?.dateTime) {
            timeLabel = `${formatKstHm(ev.start.dateTime)} ~ ${formatKstHm(
              ev.end.dateTime
            )}`;
          } else if (ev.end?.date) {
            // Google 종일 일정의 end.date는 익일(exclusive)이므로 -1일 보정
            const adjusted = addDaysYmd(ev.end.date.slice(0, 10), -1);
            endDate = adjusted >= startDate ? adjusted : startDate;
          }

          googleEvents.push({
            id: `gcal-${ev.id || Math.random().toString(36).slice(2)}`,
            category: "GOOGLE",
            title: summary || "(제목 없음)",
            subtitle: ev.location ? `📍 ${ev.location}` : "Google 캘린더",
            description: ev.description || undefined,
            startDate,
            endDate,
            timeLabel,
            isMultiDay: endDate > startDate,
            externalUrl: ev.htmlLink || null,
          });
        }
      } catch (err: any) {
        googleError = String(err?.message || "Google 캘린더 조회 실패");
      }
    }

    // 본부 구성원 목록 (이름·부서·생일 매핑용)
    const hqTenantIds = Array.from(caller.hqTenantIds);
    if (hqTenantIds.length === 0) {
      hqTenantIds.push(tid || FALLBACK_HQ_TENANT_ID);
    }

    const [
      instRes,
      profRes,
      aprRes,
      attRes,
      pubRes,
      meetingsPayload,
    ] = await Promise.all([
      supabaseAdmin
        .from("instructor")
        .select(
          "instructor_id, name, department, position, chat_position, tenant_id, role, status"
        )
        .in("tenant_id", hqTenantIds)
        .neq("status", "퇴사")
        .neq("status", "퇴직"),
      selectHqRowsByTenant(
        supabaseAdmin,
        tid,
        (withTid) => {
          let q = supabaseAdmin
            .from("hq_member_profile")
            .select(
              "instructor_id, department, job_title, work_status, birth_date, profile_extra"
            );
          if (withTid) q = q.eq("tenant_id", tid);
          return q;
        },
        ["instructor_id"]
      ),
      selectHqRowsByTenant(
        supabaseAdmin,
        tid,
        (withTid) => {
          let q = supabaseAdmin
            .from("hq_approval_doc")
            .select(
              "approval_id, drafter_id, drafter_name, drafter_dept, doc_type, title, status, effective_date, end_date, leave_type, leave_days"
            )
            .in("status", ["APPROVED", "PENDING", "IN_PROGRESS"])
            .lte("effective_date", windowEnd)
            .order("effective_date", { ascending: true })
            .limit(400);
          if (withTid) q = q.eq("tenant_id", tid);
          return q;
        },
        ["drafter_id"]
      ),
      selectHqRowsByTenant(
        supabaseAdmin,
        tid,
        (withTid) => {
          let q = supabaseAdmin
            .from("hq_attendance")
            .select(
              "attendance_id, instructor_id, work_date, work_mode, status, location_note"
            )
            .gte("work_date", windowStart)
            .lte("work_date", windowEnd)
            .in("work_mode", ["REMOTE", "FIELD", "STAGGERED"]);
          if (withTid) q = q.eq("tenant_id", tid);
          return q;
        },
        ["instructor_id"]
      ),
      selectHqRowsByTenant(
        supabaseAdmin,
        tid,
        (withTid) => {
          let q = supabaseAdmin
            .from("hq_publication")
            .select(
              "pub_id, editor_id, title, subject_line, author_name, editor_name, stage, press_deadline"
            )
            .neq("stage", "PUBLISHED")
            .gte("press_deadline", windowStart)
            .lte("press_deadline", windowEnd);
          if (withTid) q = q.eq("tenant_id", tid);
          return q;
        },
        ["editor_id"]
      ),
      readHqKvPayload<{ meetings?: HqMeetingItem[] }>(
        supabaseAdmin,
        MEETINGS_SETTING_KEY,
        MEETINGS_STORAGE_PATH,
        tid
      ).catch(() => null),
    ]);

    const profMap = new Map<string, any>();
    if (!profRes.error && profRes.data) {
      profRes.data.forEach((p: any) => profMap.set(String(p.instructor_id), p));
    }

    const hqMemberMap = new Map<
      string,
      {
        name: string;
        department: string;
        jobTitle: string;
        birthDate: string | null;
        birthIsLunar: boolean;
      }
    >();

    (instRes.data || []).forEach((inst: any) => {
      const id = String(inst.instructor_id);
      const tId = inst.tenant_id ? String(inst.tenant_id) : "";
      const roleUpper = String(inst.role || "").toUpperCase();
      const prof = profMap.get(id);
      const isHq =
        hqTenantIds.includes(tId) || roleUpper === "HQ" || Boolean(prof);
      if (!isHq) return;
      if (prof?.work_status === "퇴직") return;

      const extra =
        prof?.profile_extra && typeof prof.profile_extra === "object"
          ? prof.profile_extra
          : {};
      const isNativeHq = hqTenantIds.includes(tId);
      const isGhost =
        typeof extra.is_ghost === "boolean" ? extra.is_ghost : !isNativeHq;
      if (isGhost) return;

      hqMemberMap.set(id, {
        name: inst.name || "구성원",
        department: (prof?.department || inst.department || "본부").trim(),
        jobTitle: prof?.job_title || inst.chat_position || inst.position || "",
        birthDate: prof?.birth_date ? String(prof.birth_date).slice(0, 10) : null,
        birthIsLunar: Boolean(extra.birth_is_lunar),
      });
    });

    const internalEvents: HqCalendarEventItem[] = [];

    // 1) 휴가 및 외근·출장·재택 결재 문서
    if (!aprRes.error && aprRes.data) {
      for (const doc of aprRes.data as any[]) {
        const sDate = String(doc.effective_date || "").slice(0, 10);
        if (!sDate) continue;
        const eDate = String(doc.end_date || sDate).slice(0, 10);
        if (eDate < windowStart || sDate > windowEnd) continue;

        const isPending = doc.status !== "APPROVED";
        if (doc.doc_type === "LEAVE") {
          internalEvents.push({
            id: `leave-${doc.approval_id}`,
            category: "LEAVE",
            title: `${doc.drafter_name} · ${doc.leave_type || "휴가"}`,
            subtitle: `${doc.drafter_dept || "본부"}${
              doc.leave_days ? ` (${doc.leave_days}일)` : ""
            }`,
            startDate: sDate,
            endDate: eDate >= sDate ? eDate : sDate,
            timeLabel:
              doc.leave_type?.includes("오전")
                ? "오전 반차"
                : doc.leave_type?.includes("오후")
                  ? "오후 반차"
                  : "종일",
            isMultiDay: eDate > sDate,
            statusLabel: isPending ? "결재중" : undefined,
            linkPath: "/hq/leaves",
          });
        } else {
          const t = String(doc.title || "");
          if (
            t.includes("출장") ||
            t.includes("외근") ||
            t.includes("재택") ||
            t.includes("원격")
          ) {
            internalEvents.push({
              id: `workdoc-${doc.approval_id}`,
              category: "REMOTE",
              title: `${doc.drafter_name} · ${t}`,
              subtitle: doc.drafter_dept || "본부",
              startDate: sDate,
              endDate: eDate >= sDate ? eDate : sDate,
              timeLabel: "유연·외근",
              isMultiDay: eDate > sDate,
              statusLabel: isPending ? "결재중" : undefined,
              linkPath: "/hq/attendance",
            });
          }
        }
      }
    }

    // 2) 유연근무(재택원고 · 인쇄감리 외근 · 시차출퇴근) 체크인 기록
    if (!attRes.error && attRes.data) {
      for (const att of attRes.data as any[]) {
        const m = hqMemberMap.get(String(att.instructor_id));
        if (!m) continue;
        const modeMeta =
          ATTENDANCE_MODES[att.work_mode as HqWorkMode] ||
          ATTENDANCE_MODES.REMOTE;
        const wDate = String(att.work_date).slice(0, 10);
        internalEvents.push({
          id: `att-${att.attendance_id}`,
          category: "REMOTE",
          title: `${m.name} · ${modeMeta.shortLabel}`,
          subtitle: att.location_note
            ? `${m.department} · ${att.location_note}`
            : m.department,
          startDate: wDate,
          endDate: wDate,
          timeLabel: modeMeta.shortLabel,
          isMultiDay: false,
          linkPath: "/hq/attendance",
        });
      }
    }

    // 3) 사내 미팅 (HQ_MEETINGS / meetings.json)
    const meetings: HqMeetingItem[] = Array.isArray(meetingsPayload?.meetings)
      ? meetingsPayload.meetings
      : [];
    for (const mtg of meetings) {
      if (!mtg.has_schedule || !mtg.start_at) continue;
      const sDate = toKstYmd(mtg.start_at);
      const eDate = mtg.end_at ? toKstYmd(mtg.end_at) : sDate;
      if (eDate < windowStart || sDate > windowEnd) continue;

      const startHm = formatKstHm(mtg.start_at);
      const endHm = mtg.end_at ? formatKstHm(mtg.end_at) : "";
      const canViewMtgBody =
        caller.isHqAdmin ||
        caller.rankCode === "CEO" ||
        caller.rankCode === "SUPER_ADMIN" ||
        (caller.rankLevel ?? 0) >= 5 ||
        (mtg.organizer_id && String(mtg.organizer_id) === caller.userId) ||
        (mtg.organizer_name && mtg.organizer_name.trim() === caller.name.trim()) ||
        (mtg.attendees || []).some(
          (a) =>
            (a.member_id && String(a.member_id) === caller.userId) ||
            (!a.member_id && a.name.trim() === caller.name.trim())
        );
      internalEvents.push({
        id: `mtg-${mtg.id}`,
        category: "MEETING",
        title: mtg.title,
        subtitle:
          mtg.location_or_url ||
          `${mtg.organizer_name} 주최 (${mtg.attendees?.length || 1}명)`,
        description: canViewMtgBody ? mtg.agenda || undefined : undefined,
        startDate: sDate,
        endDate: eDate >= sDate ? eDate : sDate,
        timeLabel: endHm ? `${startHm} ~ ${endHm}` : startHm || "시간 미정",
        isMultiDay: eDate > sDate,
        linkPath: "/hq/meetings",
      });
    }

    // 4) 출판 공정 인쇄 하판 마감일
    if (!pubRes.error && pubRes.data) {
      for (const book of pubRes.data as any[]) {
        const pDate = String(book.press_deadline || "").slice(0, 10);
        if (!pDate) continue;
        internalEvents.push({
          id: `pub-${book.pub_id}`,
          category: "PUBLISHING",
          title: `하판 마감 · ${book.title}`,
          subtitle: [
            book.subject_line,
            book.editor_name ? `편집 ${book.editor_name}` : "",
          ]
            .filter(Boolean)
            .join(" · "),
          startDate: pDate,
          endDate: pDate,
          timeLabel: "인쇄 하판",
          isMultiDay: false,
          linkPath: "/hq/publishing",
        });
      }
    } else if (pubRes.error && !isMissingHqTableError(pubRes.error)) {
      // non-fatal
    }

    // 5) 법정 공휴일 + 사내 지정 휴무일
    const targetYears = Array.from(
      new Set([
        Number(windowStart.slice(0, 4)),
        year,
        Number(windowEnd.slice(0, 4)),
      ])
    );

    for (const yr of targetYears) {
      const yrHolidays = holidaysByYear[String(yr)] || [];
      for (const h of yrHolidays) {
        const sDate = String(h.start_date || "").slice(0, 10);
        if (!sDate) continue;
        const eDate = String(h.end_date || sDate).slice(0, 10);
        if (eDate < windowStart || sDate > windowEnd) continue;
        internalEvents.push({
          id: `hol-${yr}-${h.id}`,
          category: "HOLIDAY",
          title: `${h.icon || "🎌"} ${h.name}`,
          subtitle: h.is_custom ? "사내 지정 휴무일" : "법정 공휴일",
          startDate: sDate,
          endDate: eDate >= sDate ? eDate : sDate,
          timeLabel: "휴무일",
          isMultiDay: eDate > sDate,
        });
      }
    }

    // 6) 구성원 생일 (음력 등록 시 해당 해의 정확한 양력 날짜로 변환하여 표시)
    const lunarWindowIndex = buildKoreanLunarWindowIndex(windowStart, windowEnd);
    const addedBirthdayKeys = new Set<string>();

    hqMemberMap.forEach((m, memberId) => {
      if (!m.birthDate || !/^\d{4}-\d{2}-\d{2}$/.test(m.birthDate)) return;
      const mmdd = m.birthDate.slice(5, 10);
      const [birthMonth, birthDay] = mmdd.split("-").map(Number);
      if (!birthMonth || !birthDay) return;

      if (m.birthIsLunar) {
        const solarDates = lunarWindowIndex.findSolarDates(birthMonth, birthDay);
        for (const solarYmd of solarDates) {
          const dedupKey = `${solarYmd}-${memberId}`;
          if (addedBirthdayKeys.has(dedupKey)) continue;
          addedBirthdayKeys.add(dedupKey);
          const solarMmdd = solarYmd.slice(5, 10).replace("-", ".");
          internalEvents.push({
            id: `bday-${solarYmd}-${memberId}`,
            category: "BIRTHDAY",
            title: `${m.name} ${m.jobTitle || "님"} 생일 (음력)`,
            subtitle: `${m.department} · 음력 ${mmdd.replace("-", ".")} (양력 ${solarMmdd})`,
            startDate: solarYmd,
            endDate: solarYmd,
            timeLabel: `음력 ${birthMonth}.${birthDay} 생일`,
            isMultiDay: false,
          });
        }
        return;
      }

      for (const yr of targetYears) {
        // 윤년 2월 29일 생일자는 평년에 2월 28일로 표기
        const isLeapYear = (yr % 4 === 0 && yr % 100 !== 0) || yr % 400 === 0;
        const projected =
          mmdd === "02-29" && !isLeapYear ? `${yr}-02-28` : `${yr}-${mmdd}`;
        if (projected < windowStart || projected > windowEnd) continue;
        const dedupKey = `${projected}-${memberId}`;
        if (addedBirthdayKeys.has(dedupKey)) continue;
        addedBirthdayKeys.add(dedupKey);

        internalEvents.push({
          id: `bday-${projected}-${memberId}`,
          category: "BIRTHDAY",
          title: `${m.name} ${m.jobTitle || "님"} 생일`,
          subtitle: m.department,
          startDate: projected,
          endDate: projected,
          timeLabel: "생일",
          isMultiDay: false,
        });
      }
    });

    const events = mergeConsecutiveLeaveEvents([
      ...googleEvents,
      ...internalEvents,
    ]).sort((a, b) => {
      if (a.startDate !== b.startDate) return a.startDate.localeCompare(b.startDate);
      return a.category.localeCompare(b.category);
    });

    return NextResponse.json({
      success: true,
      data: {
        googleStatus: {
          configured: Boolean(gcalClient && targetCalId),
          connected: googleConnected,
          usingCustomHqCalendar: !isAcademySharedCalendar,
          calendarId: targetCalId,
          calendarTitle: targetCalId
            ? (usingSavedHqCalendar && gcalCfg.verified_calendar_title) ||
              `연동 Google 캘린더 (${targetCalId})`
            : "Google 캘린더 미연동",
          error: googleError,
        },
        events,
      },
    });
  } catch (e: any) {
    return apiFail(String(e?.message || e), 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    const body = await req.json();
    const title = String(body?.title || "").trim();
    const startDate = String(body?.startDate || "").trim();
    const endDate = String(body?.endDate || startDate).trim();
    const startTime = String(body?.startTime || "").trim();
    const endTime = String(body?.endTime || "").trim();
    const location = String(body?.location || "").trim();
    const description = String(body?.description || "").trim();

    if (!title) return apiFail("일정 제목을 입력해 주세요.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      return apiFail("시작 날짜 형식이 올바르지 않습니다.");
    }

    const supabaseAdmin = getSupabaseAdmin();
    const { integrations } = await getMergedIntegrationSettings(
      supabaseAdmin,
      caller.workspaceTenantId
    );
    const targetCalId = resolveHqCalendarId(
      integrations.google_calendar.calendar_id,
      caller.workspaceTenantId
    );

    const gcalClient = targetCalId ? getGoogleCalendarClientOrNull() : null;
    if (!gcalClient || !targetCalId) {
      return apiFail(
        "연결된 Google 캘린더가 없습니다. [설정 > 연결 설정]에서 Google 캘린더 ID를 확인해 주세요.",
        400
      );
    }

    const safeEndDate =
      /^\d{4}-\d{2}-\d{2}$/.test(endDate) && endDate >= startDate
        ? endDate
        : startDate;

    const isTimed =
      /^\d{2}:\d{2}$/.test(startTime) && /^\d{2}:\d{2}$/.test(endTime);

    const requestBody: any = {
      summary: title,
      location: location || undefined,
      description: [
        description,
        `등록자: ${caller.name} (${caller.department || "본부"})`,
      ]
        .filter(Boolean)
        .join("\n"),
    };

    if (isTimed) {
      requestBody.start = {
        dateTime: `${startDate}T${startTime}:00+09:00`,
        timeZone: "Asia/Seoul",
      };
      requestBody.end = {
        dateTime: `${safeEndDate}T${endTime}:00+09:00`,
        timeZone: "Asia/Seoul",
      };
    } else {
      requestBody.start = { date: startDate };
      requestBody.end = { date: addDaysYmd(safeEndDate, 1) };
    }

    const created = await gcalClient.events.insert({
      calendarId: targetCalId,
      requestBody,
    });

    return NextResponse.json({
      success: true,
      data: { eventId: created.data.id },
    });
  } catch (e: any) {
    return apiFail(
      `Google 캘린더 일정 등록 실패: ${String(e?.message || e)}`,
      500
    );
  }
}
