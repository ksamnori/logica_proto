/**
 * 개정 초안에서 대량으로 복제한 쌍둥이·유사 문항을 '문제은행 (27Q1)'로 분류합니다. 여러 번 실행해도 됩니다.
 *
 *   node scripts/move_draft_clones_to_27q1.mjs                       # 모의 실행 (DB 변경 없음)
 *   node scripts/move_draft_clones_to_27q1.mjs --apply [--limit N]   # 백업 후 이동
 *   node scripts/move_draft_clones_to_27q1.mjs --rollback <백업파일>  # 되돌리기
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const FROM = "문제은행 (파생)";
const TO = "문제은행 (27Q1)";
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const BACKUP_DIR = path.join(ROOT, ".question_split_backup");
const args = process.argv.slice(2);
const valueOf = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const LIMIT = args.includes("--limit") ? Number(valueOf("--limit")) : Infinity;
if (!(LIMIT > 0)) throw new Error("--limit 뒤에 1 이상의 숫자를 적으세요.");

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

async function rename(ids, from, to) {
  const chunks = Array.from({ length: Math.ceil(ids.length / 100) }, (_, i) => ids.slice(i * 100, i * 100 + 100));
  let done = 0;
  for (let i = 0; i < chunks.length; i += 4) {
    const results = await Promise.all(chunks.slice(i, i + 4).map((c) =>
      db.from("question_db").update({ book_name: to, source_book_name: to }).eq("book_name", from).in("question_id", c).select("question_id")
    ));
    for (const r of results) done += must(r, "저장 실패").length;
  }
  return done;
}

const rollbackFile = valueOf("--rollback");
if (rollbackFile) {
  const { ids } = JSON.parse(fs.readFileSync(rollbackFile, "utf8"));
  console.log(`되돌림 ${await rename(ids, TO, FROM)} / ${ids.length}`);
} else {
  const drafts = new Set(must(await db.from("textbook").select("title").eq("edition_status", "DRAFT"), "교재 조회 실패").map((b) => b.title));
  const rows = [];
  for (let cursor = ""; ; cursor = rows.at(-1).question_id) {
    const page = must(await db.from("question_db").select("question_id, source_book_name, origin:raw_source_tags->generated_from->>book_name")
      .eq("book_name", FROM).eq("raw_source_tags->>generated_via", "ANTIGRAVITY_AGENT_QUOTA")
      .gt("question_id", cursor).order("question_id").limit(1000), "문항 조회 실패");
    rows.push(...page);
    if (page.length < 1000) break;
  }
  const targets = rows.filter((r) => drafts.has(r.origin) && r.source_book_name === FROM).map((r) => r.question_id).slice(0, LIMIT);
  console.log(`대량 복제 ${rows.length}, 옮길 문항 ${targets.length}`);
  if (args.includes("--apply") && targets.length) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.writeFileSync(path.join(BACKUP_DIR, ".gitignore"), "*\n");
    const file = path.join(BACKUP_DIR, `27q1_${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(file, JSON.stringify({ from: FROM, to: TO, ids: targets }));
    console.log(`백업: ${file}\n완료 ${await rename(targets, FROM, TO)} / ${targets.length}`);
  } else console.log("모의 실행입니다. DB는 바뀌지 않았습니다.");
}
