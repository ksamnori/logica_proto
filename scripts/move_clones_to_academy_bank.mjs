/**
 * 학원에서 만든 쌍둥이·유사·복제 문항을 '문제은행 (학원)'으로 모읍니다.
 *
 *   node scripts/move_clones_to_academy_bank.mjs                       # 모의 실행 (DB 변경 없음)
 *   node scripts/move_clones_to_academy_bank.mjs --apply [--limit N]   # 백업 후 이동
 *   node scripts/move_clones_to_academy_bank.mjs --rollback <백업파일>  # 되돌리기
 *
 * 주의: src/lib/academyBank.ts 를 쓰는 코드가 배포된 뒤에 실행하세요. 이전 코드에서는 옮긴 문항이 출제 목록에 나오지 않습니다.
 *
 * 옮기는 문항
 *  - 출처가 기록된 AI·직접 자르기·복제 문항, '○○ 쌍둥이/유사' 묶음, 번호가 -T1/-S1 인 문항
 *  - 같은 교재의 같은 쪽·번호에 원본이 따로 있는 쌍둥이/유사 문항
 *  - 시험(주간테스트·중간평가 등)용으로 복제한 문항 → 시험 이름을 raw_source_tags.exam_purpose 에 남김
 * 옮기지 않는 문항
 *  - 본사 대량 생성분, 초안 교재 문항, 교재에 수록된 문항, 쌍둥이 표시만 붙은 추가문제 원본
 * 이전 교재 이름은 raw_source_tags.academy_moved_from 에 남깁니다.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const BACKUP_DIR = path.join(ROOT, ".question_split_backup");
const BANK = "문제은행 (학원)";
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
async function pool(tasks, size = 6) {
  const out = [];
  for (const group of chunk(tasks, size)) out.push(...(await Promise.all(group.map((t) => t()))));
  return out;
}
async function readAll(build) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const rows = must(await build().order("question_id").range(from, from + 999), "문항 조회 실패");
    out.push(...rows);
    if (rows.length < 1000) return out;
  }
}

const COLS =
  "question_id,book_name,source_book_name,pdf_source,derivation_type,source_question_id,question_number,sub_num,final_printed_page,detected_page_num,image_url,image_2_url,raw_source_tags";
const EXAM_RE = /(?:주간|중간|분기|단원|월간|기말)\s*(?:테스트|평가)/;
const BUNDLE_RE = /\s*(?:쌍둥이|유사)$/;
const SUFFIX_RE = /-(?:TWIN|SIMILAR|T|S)\d+$/i;
const MANUAL_IMAGE_RE = /(?:\/crop_|_paste|board_edit_|\/recrop_)/;
const nameOf = (r) => String(r.book_name || r.source_book_name || "").normalize("NFC").trim();
const baseOf = (r) => nameOf(r).replace(BUNDLE_RE, "").trim();
const numberOf = (r) => String(r.question_number || "").replace(SUFFIX_RE, "").replace(/번$/, "").trim();
const slotOf = (r) => [baseOf(r), r.final_printed_page ?? r.detected_page_num ?? "", numberOf(r), r.sub_num || 0].join("|");
const tagsOf = (r) => {
  const t = r.raw_source_tags;
  if (t && typeof t === "object" && !Array.isArray(t)) return t;
  return t ? { legacy_tag: t } : {};
};

async function buildPlan() {
  const marked = await readAll(() =>
    db.from("question_db").select(COLS).not("derivation_type", "is", null)
      .or("raw_source_tags->>generated_via.is.null,raw_source_tags->>generated_via.neq.ANTIGRAVITY_AGENT_QUOTA")
  );
  const rows = marked.filter((r) => nameOf(r) !== BANK && !tagsOf(r).variant_slot);
  const ids = new Set(marked.map((r) => r.question_id));

  const placed = new Set(
    (await pool(chunk(rows.map((r) => r.question_id), 100).map((c) => async () =>
      must(await db.from("textbook_question").select("question_id").in("question_id", c), "수록 조회 실패")
    ))).flat().map((t) => t.question_id)
  );
  // 같은 자리에 원본이 따로 있는지
  const plainTwins = rows.filter((r) => !BUNDLE_RE.test(nameOf(r)) && !SUFFIX_RE.test(r.question_number || "") && !r.source_question_id);
  const bases = [...new Set(plainTwins.map(baseOf).filter((n) => n && !EXAM_RE.test(n)))];
  const originals = (await pool(bases.map((n) => () => readAll(() => db.from("question_db").select(COLS).eq("book_name", n))), 4)).flat();
  const originalSlots = new Set(originals.filter((r) => !ids.has(r.question_id)).map(slotOf));

  const plan = [];
  const kept = {};
  const keep = (why) => { kept[why] = (kept[why] || 0) + 1; };
  for (const r of rows) {
    const name = nameOf(r);
    const tags = tagsOf(r);
    if (/초안/.test(name)) { keep("초안 교재 문항"); continue; }
    if (placed.has(r.question_id)) { keep("교재에 수록된 문항"); continue; }
    const purpose = EXAM_RE.test(name) && !BUNDLE_RE.test(name) ? name : null;
    const why = r.source_question_id || tags.generated_from ? "출처 기록 있음"
      : BUNDLE_RE.test(name) ? "쌍둥이/유사 묶음"
      : purpose ? "시험용 복제"
      : SUFFIX_RE.test(r.question_number || "") ? "-T/-S 번호"
      : /^문제은행 \(파생\)$/.test(name) ? "문제은행 (파생)"
      : originalSlots.has(slotOf(r)) ? "원본이 따로 있음" : null;
    if (!why) { keep(/추가문제/.test(name) ? "쌍둥이 표시만 있는 추가문제 원본" : "복제인지 불분명"); continue; }

    const kind = tags.twin_type || (/유사|SIMILAR/i.test(`${r.derivation_type} ${name}`) ? "유사" : r.derivation_type === "복제" ? null : "쌍둥이");
    const manual = [r.image_url, r.image_2_url].some((u) => MANUAL_IMAGE_RE.test(String(u || "")));
    plan.push({
      question_id: r.question_id,
      why,
      from: name,
      before: { book_name: r.book_name, source_book_name: r.source_book_name, raw_source_tags: r.raw_source_tags },
      patch: {
        book_name: BANK,
        source_book_name: BANK,
        raw_source_tags: {
          ...tags,
          // 지금 화면들이 쓰는 판정(직접 자른 그림이면 수동, 아니면 AI)을 그대로 기록
          generated_by: tags.generated_by || (r.derivation_type === "복제" && purpose ? "CLONE" : manual ? "MANUAL_CROP" : "AI"),
          generated_from: tags.generated_from || {
            book_name: baseOf(r) || null,
            page: r.final_printed_page ?? r.detected_page_num ?? null,
            question_number: numberOf(r) || null,
          },
          ...(kind ? { twin_type: kind } : {}),
          ...(purpose ? { exam_purpose: purpose } : {}),
          academy_moved_from: name || null,
        },
      },
    });
  }
  return { plan: plan.slice(0, LIMIT), kept };
}

const tally = (list, key) => Object.entries(list.reduce((o, x) => ({ ...o, [key(x)]: (o[key(x)] || 0) + 1 }), {})).sort((a, b) => b[1] - a[1]);

async function update(items, patchOf, guard) {
  const missed = [];
  await pool(items.map((p) => async () => {
    let q = db.from("question_db").update(patchOf(p)).eq("question_id", p.question_id);
    if (guard) q = p.before.book_name === null ? q.is("book_name", null) : q.eq("book_name", p.before.book_name);
    const done = must(await q.select("question_id"), `저장 실패 ${p.question_id}`);
    if (done.length !== 1) missed.push(p.question_id);
  }), 8);
  return missed;
}

if (ROLLBACK) {
  const items = JSON.parse(fs.readFileSync(ROLLBACK, "utf8"));
  console.log(`되돌림 ${items.length}, 실패 ${(await update(items, (p) => p.before)).length}`);
} else {
  const { plan, kept } = await buildPlan();
  console.log(`옮길 문항 ${plan.length}`);
  for (const [k, n] of tally(plan, (p) => p.why)) console.log(`  ${n}  ${k}`);
  console.log("이전 묶음");
  for (const [k, n] of tally(plan, (p) => p.from.replace(/(MAX|PRO) \d-\d/, "○").replace(/^\d학년 \d학기 (MAX|PRO)/, "○") || "(이름 없음)")) console.log(`  ${n}  ${k}`);
  console.log("그대로 두는 문항", kept);
  if (APPLY) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.writeFileSync(path.join(BACKUP_DIR, ".gitignore"), "*\n");
    const file = path.join(BACKUP_DIR, `academy_bank_${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(file, JSON.stringify(plan));
    console.log(`백업: ${file}`);
    const missed = await update(plan, (p) => p.patch, true);
    console.log(`완료 ${plan.length - missed.length}, 건너뜀 ${missed.length}`, missed.slice(0, 5));
  } else {
    if (process.env.PLAN_OUT) fs.writeFileSync(process.env.PLAN_OUT, JSON.stringify(plan));
    console.log("\n모의 실행입니다. DB는 바뀌지 않았습니다.");
  }
}
