// src/app/api/manuscript-ingest/batches/[batchId]/route.ts
// GET   : 검수 화면용 배치 상세 (대기실 문항 + 매칭된 기존 문항 + 검수 오버레이 서명 URL)
// PATCH : 검수 결정 저장 / 대상 초안 교재 지정 / 실패 배치 재시도 / 배치 폐기

import { NextRequest, NextResponse } from "next/server";
import { MANUSCRIPT_BUCKET, verifyQuestionBankStaff } from "@/lib/questionBankStaffGuard";
import { DECISIONS, differsFromMatch, matchCandidates, type Decision } from "@/lib/manuscriptIngestShared";
import { INGEST_REVIEW_MENUS, INGEST_UPLOAD_MENUS, jsonError, loadBatch } from "@/lib/manuscriptIngestServer";
import { separateForeignMatches } from "@/lib/manuscriptSeparateServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ batchId: string }> };

const MATCHED_SUMMARY_COLS =
  "question_id, book_name, question, answer, image_url, image_2_url, content_locked, visual_fingerprint, final_printed_page, question_number";
const MATCHED_SUMMARY_COLS_LEGACY =
  "question_id, book_name, question, answer, image_url, image_2_url, final_printed_page, question_number";

export async function GET(req: NextRequest, ctx: Ctx) {
  const auth = await verifyQuestionBankStaff(req, INGEST_UPLOAD_MENUS);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { db } = auth.staff;
  const { batchId } = await ctx.params;

  const { batch, error, status } = await loadBatch(db, batchId);
  if (!batch) return jsonError(status, error || "배치 없음");

  try {
    await separateForeignMatches(db, batch);
  } catch (e: any) {
    return jsonError(500, e?.message || "대기실 연결 정리 실패");
  }

  const { data: items, error: itemErr } = await db
    .from("question_ingest_staging")
    .select("*")
    .eq("batch_id", batchId)
    .order("staging_id", { ascending: true });
  if (itemErr) return jsonError(500, `대기실 문항 조회 실패: ${itemErr.message}`);

  // 매칭 후보(주 후보 + 유사 후보) 요약
  const ids = new Set<string>();
  for (const it of items || []) {
    if (it.matched_question_id) ids.add(String(it.matched_question_id));
    if (it.audit_flags?.compare_question_id) ids.add(String(it.audit_flags.compare_question_id));
    for (const c of matchCandidates(it.audit_flags).slice(0, 8)) ids.add(String(c.question_id));
  }
  let matched: any[] = [];
  if (ids.size) {
    const idList = Array.from(ids);
    let res: { data: any[] | null; error: any } = await db.from("question_db").select(MATCHED_SUMMARY_COLS).in("question_id", idList);
    if (res.error) res = await db.from("question_db").select(MATCHED_SUMMARY_COLS_LEGACY).in("question_id", idList);
    matched = res.data || [];
  }

  // 페이지 검수 오버레이 (비공개 저장소 → 1시간 서명 URL)
  let qaPages: Array<{ name: string; url: string }> = [];
  const { data: qaObjs } = await db.storage.from(MANUSCRIPT_BUCKET).list(`${batchId}/qa`, { limit: 200 });
  const qaNames = (qaObjs || []).map((o: any) => String(o.name)).filter((n) => /\.png$/i.test(n)).sort();
  if (qaNames.length) {
    const { data: signed } = await db.storage
      .from(MANUSCRIPT_BUCKET)
      .createSignedUrls(qaNames.map((n) => `${batchId}/qa/${n}`), 3600);
    qaPages = (signed || [])
      .map((s: any, i: number) => ({ name: qaNames[i], url: String(s?.signedUrl || "") }))
      .filter((x) => x.url);
  }

  let targetBook: any = null;
  if (batch.target_book_id) {
    const { data: tb } = await db
      .from("textbook")
      .select("book_id, title, edition_code, edition_status, canonical_key")
      .eq("book_id", batch.target_book_id)
      .maybeSingle();
    targetBook = tb || null;
  }

  return NextResponse.json({ success: true, batch, items: items || [], matched, qa_pages: qaPages, target_book: targetBook });
}

interface DecisionInput {
  staging_id?: number | string;
  decision?: string;
}

export async function PATCH(req: NextRequest, ctx: Ctx) {
  const auth = await verifyQuestionBankStaff(req, INGEST_REVIEW_MENUS);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { staff } = auth;
  const { db } = staff;
  const { batchId } = await ctx.params;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonError(400, "JSON 본문이 필요합니다.");
  }

  const { batch, error, status } = await loadBatch(db, batchId);
  if (!batch) return jsonError(status, error || "배치 없음");

  const action = String(body?.action || "").toLowerCase();
  if (action === "retry") {
    if (!["FAILED", "REVIEW", "SUPERSEDED", "APPLIED"].includes(batch.status)) {
      return jsonError(409, "검수 대기(REVIEW), 반영 완료(APPLIED·초안), 폐기/대체됨(SUPERSEDED), 실패(FAILED) 상태의 배치만 다시 처리할 수 있습니다.");
    }
    if (batch.status === "APPLIED" && batch.target_book_id) {
      const { data: tb } = await db
        .from("textbook")
        .select("edition_status, title")
        .eq("book_id", batch.target_book_id)
        .maybeSingle();
      if (tb && tb.edition_status && tb.edition_status !== "DRAFT") {
        return jsonError(
          409,
          `이미 정식 출간(${tb.edition_status})된 교재('${tb.title}')에 반영된 배치는 직접 재처리할 수 없습니다. 새 원고를 업로드해 새 초안 판본에 반영하세요.`
        );
      }
    }
    await db.from("question_ingest_staging").delete().eq("batch_id", batchId);
    const { error: e } = await db
      .from("ingest_batch")
      .update({ status: "UPLOADED", error: null })
      .eq("batch_id", batchId);
    if (e) return jsonError(500, e.message);
    return NextResponse.json({ success: true, status: "UPLOADED" });
  }
  if (action === "reset_apply") {
    // 반영 도중 서버가 끊겨 '반영 중'에 멈춘 배치를 검수 단계로 되돌림 (이미 반영된 행은 대기실에 기록되어 중복 생성되지 않음)
    const phase = String((batch.stats && (batch.stats as any).phase) || "");
    if (batch.status !== "PROCESSING" || phase !== "APPLYING") return jsonError(409, "반영 중 멈춘 배치가 아닙니다.");
    const { phase: _p, ...rest } = (batch.stats || {}) as Record<string, any>;
    const { error: e } = await db.from("ingest_batch").update({ status: "REVIEW", stats: rest }).eq("batch_id", batchId);
    if (e) return jsonError(500, e.message);
    return NextResponse.json({ success: true, status: "REVIEW" });
  }
  if (action === "discard") {
    if (batch.status === "APPLIED") return jsonError(409, "이미 반영된 배치는 폐기할 수 없습니다.");
    if (batch.status === "PROCESSING") return jsonError(409, "처리 중인 배치는 끝난 뒤 폐기하세요.");
    const { error: e } = await db.from("ingest_batch").update({ status: "SUPERSEDED" }).eq("batch_id", batchId);
    if (e) return jsonError(500, e.message);
    return NextResponse.json({ success: true, status: "SUPERSEDED" });
  }

  let appliedDraftBookId: string | null = null;
  if (batch.status === "APPLIED" && batch.target_book_id) {
    const { data: tb } = await db
      .from("textbook")
      .select("book_id, title, edition_status")
      .eq("book_id", batch.target_book_id)
      .maybeSingle();
    if (tb && tb.edition_status === "DRAFT") {
      appliedDraftBookId = String(tb.book_id);
    } else {
      return jsonError(409, `이미 정식 출간된 교재('${tb?.title || ""}')에 반영된 배치는 직접 수정할 수 없습니다.`);
    }
  } else if (batch.status !== "REVIEW") {
    return jsonError(409, `검수 대기(REVIEW) 또는 초안 반영(APPLIED·DRAFT) 배치만 수정할 수 있습니다. (현재: ${batch.status})`);
  }

  try {
    await separateForeignMatches(db, batch);
  } catch (e: any) {
    return jsonError(500, e?.message || "대기실 연결 정리 실패");
  }

  // 대상 초안 교재 지정
  if (body?.target_book_id !== undefined) {
    const tbId = body.target_book_id === null ? null : String(body.target_book_id).trim();
    if (tbId) {
      const { data: tb, error: tbErr } = await db
        .from("textbook")
        .select("book_id, edition_status, canonical_key")
        .eq("book_id", tbId)
        .maybeSingle();
      if (tbErr) return jsonError(500, `교재 조회 실패: ${tbErr.message}`);
      if (!tb) return jsonError(404, "대상 교재를 찾을 수 없습니다.");
      if (tb.edition_status !== "DRAFT") return jsonError(409, "초안(DRAFT) 교재에만 반영할 수 있습니다. 출간된 교재는 새 판본 초안을 만드세요.");
      if (tb.canonical_key && tb.canonical_key !== batch.canonical_key) {
        return jsonError(409, `교재 키가 다릅니다 (교재: ${tb.canonical_key}, 원고: ${batch.canonical_key}).`);
      }
    }
    const { error: e } = await db.from("ingest_batch").update({ target_book_id: tbId }).eq("batch_id", batchId);
    if (e) return jsonError(500, e.message);
  }

  // 검수 결정 저장
  const decisions: DecisionInput[] = Array.isArray(body?.decisions) ? body.decisions : [];
  if (decisions.length > 1000) return jsonError(400, "한 번에 최대 1000건까지 저장합니다.");
  const ids = decisions.map((d) => Number(d.staging_id)).filter((n) => Number.isInteger(n) && n > 0);
  let rowsById = new Map<number, any>();
  if (ids.length) {
    const { data: rows, error: rErr } = await db
      .from("question_ingest_staging")
      .select("staging_id, matched_question_id, audit_flags")
      .eq("batch_id", batchId)
      .in("staging_id", ids);
    if (rErr) return jsonError(500, rErr.message);
    rowsById = new Map((rows || []).map((r: any) => [Number(r.staging_id), r]));
  }

  const rejected: Array<{ staging_id: number; reason: string }> = [];
  const byDecision = new Map<Decision, number[]>();
  const linkFlagUpdates: Array<{ staging_id: number; audit_flags: Record<string, any> }> = [];
  for (const d of decisions) {
    const sid = Number(d.staging_id);
    let dec = String(d.decision || "").toUpperCase() as Decision;
    const row = rowsById.get(sid);
    if (!row) {
      rejected.push({ staging_id: sid, reason: "이 배치의 문항이 아닙니다." });
      continue;
    }
    if (!DECISIONS.includes(dec)) {
      rejected.push({ staging_id: sid, reason: `알 수 없는 결정: ${d.decision}` });
      continue;
    }
    const flags: Record<string, any> = row.audit_flags || {};
    const compareId = row.matched_question_id ? "" : String(flags.compare_question_id || "");
    if ((dec === "LINK_EXISTING" || dec === "CREATE_REVISION") && !row.matched_question_id && !compareId) {
      rejected.push({ staging_id: sid, reason: "연결할 기존 문항이 없습니다. (새 문항으로 등록을 선택하세요)" });
      continue;
    }
    if (appliedDraftBookId && compareId && dec !== "SKIP") {
      rejected.push({ staging_id: sid, reason: "반영할 때 제외한 문항은 '다시 처리'로 원고를 다시 검수해야 넣을 수 있습니다." });
      continue;
    }
    // 다른 교재 문항에는 합치지 않는다: 새 문항으로 등록하고 '같은 문제' 표시만 남김
    let linkSame = false;
    if (dec === "LINK_EXISTING" && compareId) {
      if (differsFromMatch(flags, compareId)) {
        rejected.push({ staging_id: sid, reason: "비교 문항과 내용이 달라 같은 문제로 연결할 수 없습니다. (새 문항 또는 개편 문항으로 등록하세요)" });
        continue;
      }
      dec = "CREATE_NEW";
      linkSame = true;
    }
    if (dec !== "SKIP" && Boolean(flags.link_same_question) !== linkSame) {
      linkFlagUpdates.push({ staging_id: sid, audit_flags: { ...flags, link_same_question: linkSame } });
    }
    if (!byDecision.has(dec)) byDecision.set(dec, []);
    byDecision.get(dec)!.push(sid);
  }

  const now = new Date().toISOString();
  for (let i = 0; i < linkFlagUpdates.length; i += 10) {
    const saved = await Promise.all(
      linkFlagUpdates.slice(i, i + 10).map((u) =>
        db.from("question_ingest_staging").update({ audit_flags: u.audit_flags }).eq("batch_id", batchId).eq("staging_id", u.staging_id)
      )
    );
    const bad = saved.find((r: any) => r.error);
    if (bad?.error) return jsonError(500, `결정 저장 실패: ${bad.error.message}`);
  }
  for (const [dec, sids] of byDecision) {
    const { error: e } = await db
      .from("question_ingest_staging")
      .update({ decision: dec, decided_by: staff.name, decided_at: now })
      .eq("batch_id", batchId)
      .in("staging_id", sids);
    if (e) return jsonError(500, `결정 저장 실패: ${e.message}`);
  }

  // 이미 초안 교재(DRAFT)에 반영된(APPLIED) 배치에서 문항을 SKIP(커트) 또는 LINK_EXISTING(복구)으로 바꾼 경우 textbook_question 및 question_db 에 즉시 반영
  if (appliedDraftBookId && byDecision.size > 0) {
    const skipSids = byDecision.get("SKIP") || [];
    if (skipSids.length > 0) {
      const { data: skipStgRows } = await db
        .from("question_ingest_staging")
        .select("staging_id, matched_question_id, audit_flags")
        .eq("batch_id", batchId)
        .in("staging_id", skipSids);
      for (const sr of skipStgRows || []) {
        const qid = sr.matched_question_id ? String(sr.matched_question_id).trim() : "";
        if (!qid) continue;
        const { data: tqs } = await db
          .from("textbook_question")
          .select("*")
          .eq("book_id", appliedDraftBookId)
          .eq("question_id", qid)
          .limit(1);
        if (tqs && tqs[0]) {
          const backup = { ...tqs[0] };
          delete backup.tq_id;
          await db.from("textbook_question").delete().eq("tq_id", tqs[0].tq_id);
          const af = { ...(sr.audit_flags || {}), cut_backup_tq: backup, cut_by: staff.name, cut_at: now };
          await db.from("question_ingest_staging").update({ audit_flags: af }).eq("staging_id", sr.staging_id);
        }
        const [{ data: qRow }, { data: otherTqs }] = await Promise.all([
          db.from("question_db").select("question_id, content_locked").eq("question_id", qid).maybeSingle(),
          db.from("textbook_question").select("tq_id").eq("question_id", qid).limit(1),
        ]);
        if (qRow && !qRow.content_locked && (!otherTqs || otherTqs.length === 0)) {
          await db.from("question_db").update({ is_hidden: true }).eq("question_id", qid);
        }
      }
    }

    const restoreSids = [...(byDecision.get("LINK_EXISTING") || []), ...(byDecision.get("CREATE_NEW") || [])];
    if (restoreSids.length > 0) {
      const { data: restStgRows } = await db
        .from("question_ingest_staging")
        .select("staging_id, placement_key, matched_question_id, payload, audit_flags")
        .eq("batch_id", batchId)
        .in("staging_id", restoreSids);
      for (const sr of restStgRows || []) {
        const qid = sr.matched_question_id ? String(sr.matched_question_id).trim() : "";
        if (!qid) continue;
        await db.from("question_db").update({ is_hidden: false }).eq("question_id", qid);
        const af = { ...(sr.audit_flags || {}) };
        const backup = af.cut_backup_tq && typeof af.cut_backup_tq === "object" ? { ...af.cut_backup_tq } : null;
        const pk = String(backup?.placement_key || sr.placement_key || "");
        if (pk) {
          const { data: existTq } = await db
            .from("textbook_question")
            .select("tq_id")
            .eq("book_id", appliedDraftBookId)
            .eq("placement_key", pk)
            .limit(1);
          if (!existTq || existTq.length === 0) {
            const pl = (sr.payload || {}) as Record<string, any>;
            await db.from("textbook_question").insert(
              backup || {
                book_id: appliedDraftBookId,
                page_number: parseInt(String(pl.final_printed_page ?? pl.detected_page_num ?? "0"), 10) || 0,
                question_number: String(pl.question_number ?? "Q"),
                sub_num: Number(pl.sub_num ?? 0) || 0,
                sub_sub_num: Number(pl.sub_sub_num ?? 0) || 0,
                sort_order: Number(pl.sort_order ?? 0) || 900,
                question_category: "일반",
                problem_type: pl.problem_type || "SUBJECTIVE",
                question_id: qid,
                difficulty: pl.difficulty || "중",
                question: pl.question || null,
                raw_metadata: pl,
                corner_name: pl.corner_name || pl.sub_unit || null,
                placement_key: pk,
                ingest_batch_id: batchId,
              }
            );
          }
        }
      }
    }
  }

  // 후보가 여러 개였던 문항에서 검수자가 특정 기존 문항을 골랐을 때
  const picks: Array<{ staging_id?: number; matched_question_id?: string }> = Array.isArray(body?.picks) ? body.picks : [];
  for (const p of picks.slice(0, 500)) {
    const sid = Number(p.staging_id);
    const qid = String(p.matched_question_id || "").trim();
    if (!Number.isInteger(sid) || !qid) continue;
    const { data: row } = await db
      .from("question_ingest_staging")
      .select("audit_flags")
      .eq("batch_id", batchId)
      .eq("staging_id", sid)
      .maybeSingle();
    const af: any = row?.audit_flags || {};
    if (!matchCandidates(af).some((c) => String(c.question_id) === qid)) {
      rejected.push({ staging_id: sid, reason: "후보 목록에 없는 문항은 고를 수 없습니다." });
      continue;
    }
    await db
      .from("question_ingest_staging")
      .update({ matched_question_id: qid, decided_by: staff.name, decided_at: now })
      .eq("batch_id", batchId)
      .eq("staging_id", sid);
  }
  // 고른 문항이 다른 교재 문항이면 비교 문항으로만 남긴다
  if (picks.length) {
    try {
      await separateForeignMatches(db, batch);
    } catch (e: any) {
      return jsonError(500, e?.message || "대기실 연결 정리 실패");
    }
  }

  // 검수자가 불필요한 중복·장식 크롭 이미지를 전체 또는 슬롯별(1번/2번 그림)로 제외하거나 되돌릴 때
  const dropImages: Array<{ staging_id?: number; drop?: boolean; slot?: "all" | 1 | 2 }> = Array.isArray(body?.drop_images) ? body.drop_images : [];
  for (const di of dropImages.slice(0, 500)) {
    const sid = Number(di.staging_id);
    if (!Number.isInteger(sid) || sid <= 0) continue;
    const { data: row } = await db
      .from("question_ingest_staging")
      .select("payload, visual_fingerprint, audit_flags")
      .eq("batch_id", batchId)
      .eq("staging_id", sid)
      .maybeSingle();
    if (!row) continue;
    const pl: Record<string, any> = { ...(row.payload || {}) };
    const af: Record<string, any> = { ...(row.audit_flags || {}) };
    let nextVfp: string | null = row.visual_fingerprint || null;

    if (!pl._orig_images) {
      if (pl._dropped_images) {
        const legacy = pl._dropped_images;
        pl._orig_images = {
          slot1: { url: legacy.image_url ?? null, box: legacy.image_box ?? null, type: legacy.image_type ?? null },
          slot2: { url: legacy.image_2_url ?? null, box: legacy.image_2_box ?? null, type: legacy.image_2_type ?? null },
          visual_fingerprint: legacy.visual_fingerprint ?? null,
          clean_question: pl.question ?? "",
          full_question: pl.question_with_visual_text ?? pl.question ?? "",
        };
        pl._dropped_slots = [1, 2];
      } else if (pl.image_url || pl.image_2_url) {
        pl._orig_images = {
          slot1: { url: pl.image_url ?? null, box: pl.image_box ?? null, type: pl.image_type ?? null },
          slot2: { url: pl.image_2_url ?? null, box: pl.image_2_box ?? null, type: pl.image_2_type ?? null },
          visual_fingerprint: nextVfp,
          clean_question: pl.question ?? "",
          full_question: pl.question_with_visual_text ?? pl.question ?? "",
        };
      }
    }

    const orig = pl._orig_images;
    if (!orig) continue;

    const prevDropped = new Set<number>(Array.isArray(pl._dropped_slots) ? pl._dropped_slots.map(Number) : []);
    const shouldDrop = di.drop !== false;
    const slotReq = di.slot === 1 || di.slot === 2 ? di.slot : "all";
    const availableSlots = [1, 2].filter((s) => Boolean(orig[`slot${s}`]?.url));

    if (slotReq === "all") {
      prevDropped.clear();
      if (shouldDrop) availableSlots.forEach((s) => prevDropped.add(s));
    } else {
      if (shouldDrop) prevDropped.add(slotReq);
      else prevDropped.delete(slotReq);
    }

    const active = availableSlots
      .filter((s) => !prevDropped.has(s))
      .map((s) => orig[`slot${s}`]);

    pl.image_url = active[0]?.url ?? null;
    pl.image_box = active[0]?.box ?? null;
    pl.image_type = active[0]?.type ?? null;
    pl.image_2_url = active[1]?.url ?? null;
    pl.image_2_box = active[1]?.box ?? null;
    pl.image_2_type = active[1]?.type ?? null;
    pl.has_visual = active.length > 0;

    if (active.length === 0) {
      nextVfp = null;
      if (orig.full_question) pl.question = orig.full_question;
      if (Array.isArray(af.audit_warnings)) {
        af.audit_warnings = af.audit_warnings.filter((w: any) => w?.code !== "UNEXPECTED_VISUAL");
      }
    } else {
      nextVfp = orig.visual_fingerprint ?? null;
      if (orig.clean_question) pl.question = orig.clean_question;
    }

    const droppedArr = Array.from(prevDropped).filter((s) => availableSlots.includes(s)).sort();
    if (droppedArr.length > 0) {
      pl._dropped_slots = droppedArr;
      pl._dropped_images = { active_count: active.length, dropped_slots: droppedArr };
      af.image_dropped_by = staff.name;
    } else {
      delete pl._dropped_slots;
      delete pl._dropped_images;
      delete pl._orig_images;
      delete af.image_dropped_by;
    }

    await db
      .from("question_ingest_staging")
      .update({ payload: pl, visual_fingerprint: nextVfp, audit_flags: af })
      .eq("batch_id", batchId)
      .eq("staging_id", sid);
  }

  // 비문항(개념 노트 / 풀이 팁 / 학습 목표 -> question_db_n 적재 대상) 포함/제외 및 카드 이미지 제외 토글
  const npUpdates: Array<{ placement_key?: string; decision?: string; drop_image?: boolean }> = Array.isArray(body?.non_problem_updates)
    ? body.non_problem_updates
    : [];
  if (npUpdates.length > 0) {
    const curStats: Record<string, any> = batch.stats && typeof batch.stats === "object" ? { ...(batch.stats as Record<string, any>) } : {};
    const curNps: Array<Record<string, any>> = Array.isArray(curStats.non_problems)
      ? curStats.non_problems.map((x: any) => ({ ...(x || {}) }))
      : [];
    const byPk = new Map<string, Record<string, any>>();
    for (const np of curNps) {
      if (np?.placement_key) byPk.set(String(np.placement_key), np);
    }
    let changedNp = false;
    for (const upd of npUpdates.slice(0, 500)) {
      const pk = String(upd?.placement_key || "").trim();
      const target = byPk.get(pk);
      if (!target) continue;
      if (upd.decision !== undefined) {
        const d = String(upd.decision).toUpperCase();
        if (d === "INCLUDE" || d === "SKIP") {
          target.decision = d;
          target.decided_by = staff.name;
          changedNp = true;
        }
      }
      if (upd.drop_image !== undefined) {
        if (upd.drop_image) {
          if (!target._orig_card_image && (target.card_image_url || target.image_url)) {
            target._orig_card_image = {
              card_image_url: target.card_image_url ?? null,
              image_url: target.image_url ?? null,
              image_box: target.image_box ?? null,
            };
          }
          target.card_image_url = null;
          target.image_url = null;
          target.image_box = null;
          changedNp = true;
        } else if (target._orig_card_image) {
          target.card_image_url = target._orig_card_image.card_image_url ?? null;
          target.image_url = target._orig_card_image.image_url ?? null;
          target.image_box = target._orig_card_image.image_box ?? null;
          delete target._orig_card_image;
          changedNp = true;
        }
      }
    }
    if (changedNp) {
      curStats.non_problems = curNps;
      const { error: npSaveErr } = await db.from("ingest_batch").update({ stats: curStats }).eq("batch_id", batchId);
      if (npSaveErr) return jsonError(500, `비문항 설정 저장 실패: ${npSaveErr.message}`);

      // 이미 초안 교재(DRAFT)에 반영된 배치라면 question_db_n 의 is_hidden / card_image_url 도 즉시 동기화
      if (appliedDraftBookId) {
        for (const upd of npUpdates.slice(0, 500)) {
          const pk = String(upd?.placement_key || "").trim();
          const target = byPk.get(pk);
          if (!target || !pk) continue;
          const qdbnPatch: Record<string, any> = { updated_at: new Date().toISOString() };
          if (upd.decision !== undefined) {
            qdbnPatch.is_hidden = String(target.decision || "INCLUDE").toUpperCase() === "SKIP";
          }
          if (upd.drop_image !== undefined) {
            qdbnPatch.card_image_url = target.card_image_url ?? null;
            qdbnPatch.image_url = target.image_url ?? null;
            qdbnPatch.image_box = target.image_box ?? null;
          }
          await db
            .from("question_db_n")
            .update(qdbnPatch)
            .eq("book_id", appliedDraftBookId)
            .eq("placement_key", pk);
        }
      }
    }
  }

  return NextResponse.json({ success: rejected.length === 0, rejected });
}
