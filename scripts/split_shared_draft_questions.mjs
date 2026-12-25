/**
 * 초안(DRAFT) 교재가 다른 교재와 함께 쓰는(합쳐진) 문항을 교재별 문항으로 분리합니다.
 *
 *   node scripts/split_shared_draft_questions.mjs                      # 모의 실행 (DB 변경 없음)
 *   node scripts/split_shared_draft_questions.mjs --apply [--limit N]  # 백업 후 실제 분리
 *   node scripts/split_shared_draft_questions.mjs --rollback <백업파일>  # 되돌리기
 *
 * 규칙
 *  - 출간본과 함께 쓰는 문항: 기존 문항은 출간본에 그대로 두고, 초안 쪽에 새 문항을 만든다.
 *  - 초안끼리 함께 쓰는 문항: 문항의 book_name 과 같은 교재가 기존 문항을 갖고, 나머지 초안에 새 문항을 만든다.
 *    기존 문항의 그림이 다른 교재 그림으로 덮였으면 자기 원고의 그림으로 되돌린다.
 *  - 분리한 문항끼리는 SAME_AS 로 연결하고, 쌍둥이/유사 문제는 새 문항에서도 쓰도록 관계를 추가한다.
 *  - 전자칠판 배치 정보(prob:문항번호)와 원고 대기실의 문항 번호도 함께 바꾼다.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const BACKUP_DIR = path.join(ROOT, ".question_split_backup");
const SOURCE = "SPLIT_SHARED";
const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const LIMIT = args.includes("--limit") ? Number(args[args.indexOf("--limit") + 1]) : Infinity;
const ROLLBACK = args.includes("--rollback") ? args[args.indexOf("--rollback") + 1] : null;
if (args.includes("--limit") && !(LIMIT > 0)) throw new Error("--limit 뒤에 1 이상의 숫자를 적으세요.");

const env = {};
for (const line of fs.readFileSync(path.join(ROOT, ".env.local"), "utf8").replace(/^\uFEFF/, "").split(/\r?\n/)) {
  const m = line.match(/^\s*(?:export )?([A-Z_0-9]+)\s*=\s*(.*)$/);
  if (m) env[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, "$2");
}
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

const must = ({ data, error }, what) => {
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
};
const chunk = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));
async function pool(tasks, size = 5) {
  const out = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < tasks.length) {
        const i = next++;
        out[i] = await tasks[i]();
      }
    })
  );
  return out;
}
async function readAll(build, size = 1000) {
  const out = [];
  for (let from = 0; ; from += size) {
    const rows = must(await build().range(from, from + size - 1), "조회 실패");
    out.push(...rows);
    if (rows.length < size) return out;
  }
}
async function readIn(table, cols, col, ids, order, n = 80, refine = (q) => q) {
  const parts = chunk([...new Set(ids)], n);
  const rows = await pool(parts.map((p) => () => readAll(() => refine(db.from(table).select(cols).in(col, p)).order(order))));
  return rows.flat();
}

/** 문자열·객체 열쇠 어디에 있든 옛 문항 번호를 새 번호로 바꾼다 */
function remap(value, idMap) {
  let text = JSON.stringify(value ?? null);
  for (const [oldId, newId] of idMap) if (text.includes(oldId)) text = text.replaceAll(oldId, newId);
  return JSON.parse(text);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const asText = (v) => (v == null ? null : typeof v === "string" ? v : JSON.stringify(v));

/** 원고에 적힌 자기 교재 그림 */
function ownImage(meta) {
  return {
    image_url: meta.image_url || null,
    image_box: meta.image_box ?? null,
    image_type: meta.image_type ? String(meta.image_type).slice(0, 20) : null,
    image_2_url: meta.image_2_url || null,
    image_2_box: asText(meta.image_2_box),
    image_2_type: meta.image_2_type ? String(meta.image_2_type).slice(0, 20) : null,
    visual_fingerprint: meta.visual_fingerprint || null,
    ...(meta.visual_desc ? { visual_desc: meta.visual_desc } : {}),
    has_visual: true,
  };
}
const needsOwnImage = (row, tq) =>
  Boolean(tq.raw_metadata?.image_url) && tq.raw_metadata.image_url !== (row.image_url || "");

async function buildPlan() {
  const books = await readAll(() => db.from("textbook").select("book_id,title,edition_status,canonical_key").order("book_id"));
  const bookById = new Map(books.map((b) => [String(b.book_id), b]));
  const isDraft = (tq) => bookById.get(String(tq.book_id))?.edition_status === "DRAFT";
  const draftIds = books.filter((b) => b.edition_status === "DRAFT").map((b) => b.book_id);

  const draftTqs = await readIn("textbook_question", "tq_id,question_id", "book_id", draftIds, "tq_id", 8);
  const placements = await readIn(
    "textbook_question", "tq_id,book_id,question_id,page_number", "question_id",
    draftTqs.map((t) => t.question_id).filter(Boolean), "tq_id"
  );
  const byQuestion = new Map();
  for (const t of placements) byQuestion.set(t.question_id, [...(byQuestion.get(t.question_id) || []), t]);
  const sharedIds = [...byQuestion].filter(([, l]) => l.length > 1).map(([id]) => id).sort().slice(0, LIMIT);

  const rows = new Map((await readIn("question_db", "*", "question_id", sharedIds, "question_id", 40)).map((r) => [r.question_id, r]));
  const draftPlacementIds = sharedIds.flatMap((id) => byQuestion.get(id).filter(isDraft).map((t) => t.tq_id));
  const fullTq = new Map((await readIn("textbook_question", "*", "tq_id", draftPlacementIds, "tq_id", 60)).map((t) => [t.tq_id, t]));

  const splits = [];
  const imageFixes = [];
  const links = [];
  const problems = [];
  for (const id of sharedIds) {
    const row = rows.get(id);
    const list = byQuestion.get(id);
    const drafts = list.filter(isDraft).map((t) => fullTq.get(t.tq_id));
    const titleOf = (t) => bookById.get(String(t.book_id)).title;
    if (!row) { problems.push([id, "문항 없음"]); continue; }
    if (new Set(drafts.map((t) => t.book_id)).size !== drafts.length) { problems.push([id, "같은 초안에 두 번 수록"]); continue; }

    let keeper = null;
    if (list.length === drafts.length) {
      const owners = drafts.filter((t) => titleOf(t) === row.book_name);
      if (owners.length !== 1 || row.content_locked) { problems.push([id, "주인 교재를 정할 수 없음"]); continue; }
      keeper = owners[0];
      if (needsOwnImage(row, keeper)) imageFixes.push({ question_id: id, before: row, patch: ownImage(keeper.raw_metadata) });
    }
    const created = [];
    for (const tq of drafts) {
      if (tq === keeper) continue;
      const newId = randomUUID();
      const meta = tq.raw_metadata || {};
      const now = new Date().toISOString();
      const next = {
        ...row,
        question_id: newId,
        book_name: titleOf(tq),
        source_book_name: titleOf(tq),
        pdf_source: meta.pdf_source || null,
        detected_page_num: Number.parseInt(meta.detected_page_num, 10) || null,
        final_printed_page: String(meta.final_printed_page ?? tq.page_number ?? "").slice(0, 20) || null,
        question_number: tq.question_number,
        sub_num: tq.sub_num ?? 0,
        sub_sub_num: tq.sub_sub_num ?? 0,
        source_fingerprint: tq.source_fingerprint || meta.source_fingerprint || null,
        ...(needsOwnImage(row, tq) ? ownImage(meta) : {}),
        raw_source_tags: { ...(row.raw_source_tags || {}), split_from: { question_id: id, at: now } },
        content_locked: false,
        locked_at: null,
        lock_reason: null,
        image_revision: 1,
        created_at: now,
        updated_at: now,
      };
      delete next.content_hash;
      splits.push({ oldId: id, newId, tq, series: bookById.get(String(tq.book_id)).canonical_key?.split("|")[1], row: next });
      created.push(splits.at(-1));
      links.push([newId, id]);
    }
    // 출간본에서 함께 떨어져 나온 초안끼리도 같은 문제로 연결
    for (let i = 0; i < created.length; i++)
      for (let j = i + 1; j < created.length; j++) links.push([created[i].newId, created[j].newId]);
  }

  // 쌍둥이/유사 관계: 새 문항에서도 그대로 쓰도록 추가 (기존 관계는 유지)
  const newByOld = new Map();
  for (const s of splits) newByOld.set(s.oldId, [...(newByOld.get(s.oldId) || []), s.newId]);
  const twins = (
    await readIn("question_relation", "relation_id,from_question_id,to_question_id,relation_type,source", "to_question_id",
      [...newByOld.keys()], "relation_id", 80, (q) => q.in("relation_type", ["TWIN_OF", "SIMILAR_TO"]))
  ).filter((r) => r.source !== "LEGACY_BACKFILL");
  const relation = (from, to, type) => ({
    from_question_id: from, to_question_id: to, relation_type: type, source: SOURCE, created_by: SOURCE, note: "합쳐진 문항 분리",
  });
  const relations = [
    ...links.map(([a, b]) => relation(a, b, "SAME_AS")),
    ...twins.flatMap((r) => newByOld.get(r.to_question_id).map((id) => relation(r.from_question_id, id, r.relation_type))),
  ];

  // 전자칠판 배치 정보와 원고 대기실
  const idMapByBook = new Map();
  for (const s of splits) {
    const key = String(s.tq.book_id);
    idMapByBook.set(key, [...(idMapByBook.get(key) || []), [s.oldId, s.newId]]);
  }
  const touchedBooks = [...idMapByBook.keys()];
  const bookTqs = await readIn("textbook_question", "tq_id,book_id,question_id,raw_metadata", "book_id", touchedBooks, "tq_id", 2);
  const newByTq = new Map(splits.map((s) => [s.tq.tq_id, s.newId]));
  const tqUpdates = [];
  for (const t of bookTqs) {
    const meta = remap(t.raw_metadata, idMapByBook.get(String(t.book_id)));
    const patch = {};
    if (newByTq.has(t.tq_id)) patch.question_id = newByTq.get(t.tq_id);
    if (!same(meta, t.raw_metadata)) patch.raw_metadata = meta;
    if (Object.keys(patch).length) tqUpdates.push({ tq_id: t.tq_id, before: { question_id: t.question_id, raw_metadata: t.raw_metadata }, patch });
  }
  const batches = await readIn("ingest_batch", "batch_id,target_book_id,status,stats", "target_book_id", touchedBooks, "batch_id", 5);
  const batchUpdates = [];
  for (const b of batches) {
    const stats = remap(b.stats, idMapByBook.get(String(b.target_book_id)));
    if (!same(stats, b.stats)) batchUpdates.push({ batch_id: b.batch_id, before: b.stats, patch: stats });
  }
  const batchBook = new Map(batches.map((b) => [b.batch_id, String(b.target_book_id)]));
  const stagingUpdates = [];
  const staged = await readIn("question_ingest_staging", "staging_id,batch_id,placement_key,decision,matched_question_id,audit_flags", "batch_id",
    splits.map((s) => s.tq.ingest_batch_id).filter(Boolean), "staging_id", 5);
  const splitByStage = new Map(splits.map((s) => [`${s.tq.ingest_batch_id}|${s.tq.placement_key}`, s]));
  for (const s of staged) {
    const split = splitByStage.get(`${s.batch_id}|${s.placement_key}`);
    if (!split || s.matched_question_id !== split.oldId || batchBook.get(s.batch_id) !== String(split.tq.book_id)) continue;
    stagingUpdates.push({
      staging_id: s.staging_id,
      before: { matched_question_id: s.matched_question_id, audit_flags: s.audit_flags },
      patch: {
        matched_question_id: split.newId,
        audit_flags: { ...(s.audit_flags || {}), applied_new_question: true, original_matched_question_id: split.oldId, split_from_shared: true },
      },
    });
  }
  return { sharedIds, splits, imageFixes, relations, twins: twins.length, links: links.length, tqUpdates, batchUpdates, stagingUpdates, problems };
}

function report(p) {
  console.log(`합쳐진 문항            ${p.sharedIds.length}`);
  console.log(`새로 만들 문항          ${p.splits.length}  ${JSON.stringify(p.splits.reduce((o, s) => ({ ...o, [s.series]: (o[s.series] || 0) + 1 }), {}))}`);
  console.log(`  그중 자기 그림 사용    ${p.splits.filter((s) => s.row.visual_fingerprint !== undefined && s.tq.raw_metadata?.image_url === s.row.image_url && s.row.image_url).length} / 그림 있는 문항 ${p.splits.filter((s) => s.row.image_url).length}`);
  console.log(`그림을 되돌릴 기존 초안   ${p.imageFixes.length}`);
  console.log(`같은 문제 연결           ${p.links}`);
  console.log(`쌍둥이/유사 관계 추가     ${p.relations.length - p.links}  (기존 ${p.twins})`);
  console.log(`교재 수록 정보 수정       ${p.tqUpdates.length}  (칠판 배치 포함 ${p.tqUpdates.filter((t) => t.patch.raw_metadata).length})`);
  console.log(`원고 배치 / 대기실 수정    ${p.batchUpdates.length} / ${p.stagingUpdates.length}`);
  console.log(`건너뜀                  ${p.problems.length}`, p.problems.slice(0, 5));
}

async function apply(p) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.writeFileSync(path.join(BACKUP_DIR, ".gitignore"), "*\n");
  const file = path.join(BACKUP_DIR, `split_${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.writeFileSync(file, JSON.stringify({
    newIds: p.splits.map((s) => s.newId),
    imageFixes: p.imageFixes, tqUpdates: p.tqUpdates, batchUpdates: p.batchUpdates, stagingUpdates: p.stagingUpdates,
  }));
  console.log(`백업: ${file}`);

  // 새 문항과 관계를 먼저 만들고, 교재 연결은 마지막에 바꾼다 (중간에 멈춰도 화면은 그대로)
  await pool(chunk(p.splits.map((s) => s.row), 40).map((rows) => async () => must(await db.from("question_db").insert(rows), "문항 생성 실패")), 3);
  await pool(chunk(p.relations, 300).map((rows) => async () =>
    must(await db.from("question_relation").upsert(rows, { onConflict: "from_question_id,to_question_id,relation_type", ignoreDuplicates: true }), "관계 저장 실패")), 3);

  const missed = [];
  await pool(p.tqUpdates.map((u) => async () => {
    const done = must(await db.from("textbook_question").update(u.patch).eq("tq_id", u.tq_id).eq("question_id", u.before.question_id).select("tq_id"), "수록 정보 수정 실패");
    if (done.length !== 1) missed.push(["tq", u.tq_id]);
  }), 6);
  await pool(p.batchUpdates.map((u) => async () => must(await db.from("ingest_batch").update({ stats: u.patch }).eq("batch_id", u.batch_id), "배치 수정 실패")), 3);
  await pool(p.stagingUpdates.map((u) => async () => {
    const done = must(await db.from("question_ingest_staging").update(u.patch).eq("staging_id", u.staging_id).eq("matched_question_id", u.before.matched_question_id).select("staging_id"), "대기실 수정 실패");
    if (done.length !== 1) missed.push(["staging", u.staging_id]);
  }), 6);
  await pool(p.imageFixes.map((u) => async () => {
    const done = must(await db.from("question_db").update(u.patch).eq("question_id", u.question_id).eq("image_url", u.before.image_url).select("question_id"), "그림 되돌리기 실패");
    if (done.length !== 1) missed.push(["image", u.question_id]);
  }), 6);
  console.log(`완료. 반영되지 않은 행 ${missed.length}`, missed.slice(0, 10));
}

async function rollback(file) {
  const b = JSON.parse(fs.readFileSync(file, "utf8"));
  await pool(b.tqUpdates.map((u) => async () => must(await db.from("textbook_question").update(u.before).eq("tq_id", u.tq_id), "수록 정보 복원 실패")), 6);
  await pool(b.batchUpdates.map((u) => async () => must(await db.from("ingest_batch").update({ stats: u.before }).eq("batch_id", u.batch_id), "배치 복원 실패")), 3);
  await pool(b.stagingUpdates.map((u) => async () => must(await db.from("question_ingest_staging").update(u.before).eq("staging_id", u.staging_id), "대기실 복원 실패")), 6);
  await pool(b.imageFixes.map((u) => async () => {
    const old = Object.fromEntries(Object.keys(u.patch).map((k) => [k, u.before[k] ?? null]));
    must(await db.from("question_db").update({ ...old, has_visual: Boolean(u.before.has_visual) }).eq("question_id", u.question_id), "그림 복원 실패");
  }), 6);
  for (const ids of chunk(b.newIds, 80)) {
    must(await db.from("question_relation").delete().eq("source", SOURCE).in("from_question_id", ids), "관계 삭제 실패");
    must(await db.from("question_relation").delete().eq("source", SOURCE).in("to_question_id", ids), "관계 삭제 실패");
    must(await db.from("question_db").delete().in("question_id", ids), "새 문항 삭제 실패");
  }
  console.log("되돌리기 완료");
}

if (ROLLBACK) await rollback(ROLLBACK);
else {
  const plan = await buildPlan();
  report(plan);
  if (APPLY) await apply(plan);
  else console.log("\n모의 실행입니다. DB는 바뀌지 않았습니다.");
}
