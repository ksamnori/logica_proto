#!/usr/bin/env node
/**
 * scripts/reset_twin_similar_links.mjs
 *
 * 기존 잘못 연결된 쌍둥이·유사 고정 링크(parent_question_id, parent_relations, related_question_ids,
 * question_relation 의 TWIN_OF / SIMILAR_TO)를 백업한 뒤 안전하게 초기화합니다.
 *
 * 보존 대상 (절대 건드리지 않음):
 *   - question_db.origin_question_id (개편 문항 계보)
 *   - question_relation 의 REVISION_OF / SAME_AS
 *   - 부모 이미지를 image_box 로 공유하는 소문항 또는 동일 교재 일반 소문항(존재 시 자동 보존)
 *
 * 사용법:
 *   node scripts/reset_twin_similar_links.mjs              (백업 후 리셋 실행)
 *   node scripts/reset_twin_similar_links.mjs --dry-run    (변경 대상만 점검)
 *   node scripts/reset_twin_similar_links.mjs --rollback   (최근 백업으로 복원)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const map = {};
  const envText = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  for (const rawLine of envText.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim();
    }
    if (key && val) map[key] = val;
  }
  return map;
}

const dotEnv = parseEnvFile(path.join(ROOT_DIR, ".env.local"));
const SUPABASE_URL = dotEnv.NEXT_PUBLIC_SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_KEY = dotEnv.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error("❌ .env.local 에 NEXT_PUBLIC_SUPABASE_URL 또는 SUPABASE_SERVICE_ROLE_KEY 가 없습니다.");
  process.exit(1);
}

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const ROLLBACK = args.includes("--rollback");

const BACKUP_DIR = path.join(ROOT_DIR, ".taxonomy_reestablish", "backups");
const LATEST_TWIN_BACKUP = path.join(BACKUP_DIR, "latest_twin_links_backup.json");
fs.mkdirSync(BACKUP_DIR, { recursive: true });

const sb = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

async function runPool(items, concurrency, fn) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) break;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

async function fetchLinkedQuestionRows() {
  const rows = [];
  let offset = 0;
  while (true) {
    const { data, error } = await sb
      .from("question_db")
      .select(
        "question_id, parent_question_id, parent_relations, related_question_ids, derivation_type, problem_type, book_name, source_book_name, question_number, sub_num, image_url, image_box"
      )
      .or("parent_question_id.not.is.null,parent_relations.not.is.null,related_question_ids.not.is.null")
      .order("question_id", { ascending: true })
      .range(offset, offset + 999);
    if (error) throw new Error(`question_db 조회 실패: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    offset += data.length;
    if (data.length < 1000) break;
  }
  return rows;
}

async function fetchTwinSimilarRelationRows() {
  const rows = [];
  let offset = 0;
  while (true) {
    const { data, error } = await sb
      .from("question_relation")
      .select("*")
      .in("relation_type", ["TWIN_OF", "SIMILAR_TO"])
      .order("relation_id", { ascending: true })
      .range(offset, offset + 999);
    if (error) {
      if (error.code === "42P01") return [];
      throw new Error(`question_relation 조회 실패: ${error.message}`);
    }
    if (!data || data.length === 0) break;
    rows.push(...data);
    offset += data.length;
    if (data.length < 1000) break;
  }
  return rows;
}

async function runRollback() {
  if (!fs.existsSync(LATEST_TWIN_BACKUP)) {
    console.error(`❌ 복원할 백업 파일이 없습니다: ${LATEST_TWIN_BACKUP}`);
    process.exit(1);
  }
  const backup = JSON.parse(fs.readFileSync(LATEST_TWIN_BACKUP, "utf8"));
  const qRows = backup.question_db_rows || [];
  const relRows = backup.question_relation_rows || [];
  console.log(`⏪ [ROLLBACK] question_db ${qRows.length}건, question_relation ${relRows.length}건 복원 중...`);

  let ok = 0;
  await runPool(qRows, 15, async (r) => {
    const { error } = await sb
      .from("question_db")
      .update({
        parent_question_id: r.parent_question_id ?? null,
        parent_relations: r.parent_relations ?? null,
        related_question_ids: r.related_question_ids ?? null,
        derivation_type: r.derivation_type ?? null,
      })
      .eq("question_id", r.question_id);
    if (error) throw new Error(`복원 실패 (${r.question_id}): ${error.message}`);
    ok++;
  });

  for (let i = 0; i < relRows.length; i += 200) {
    const chunk = relRows.slice(i, i + 200).map(({ relation_id: _id, ...rest }) => rest);
    const { error } = await sb
      .from("question_relation")
      .upsert(chunk, { onConflict: "from_question_id,to_question_id,relation_type", ignoreDuplicates: true });
    if (error) console.warn("⚠️ question_relation 일부 복원 경고:", error.message);
  }
  console.log(`✅ 복원 완료 (question_db ${ok}건, question_relation ${relRows.length}건)`);
}

async function runReset() {
  const t0 = Date.now();
  console.log(`🔍 기존 쌍둥이·유사 연결 데이터 조회 중...${DRY_RUN ? " (DRY-RUN)" : ""}`);
  const [linkedRows, relRows] = await Promise.all([fetchLinkedQuestionRows(), fetchTwinSimilarRelationRows()]);

  const parentIds = Array.from(new Set(linkedRows.map((r) => r.parent_question_id).filter(Boolean)));
  const parentMap = new Map();
  for (let i = 0; i < parentIds.length; i += 200) {
    const { data } = await sb
      .from("question_db")
      .select("question_id, book_name, source_book_name, image_url")
      .in("question_id", parentIds.slice(i, i + 200));
    for (const p of data || []) parentMap.set(p.question_id, p);
  }

  // 본교재·워크북 실제 수록 여부 확인 (파생 문항인데 교재명이 본교재 이름이고 derivation_type 이 비어 있던 문항 보호)
  const linkedQids = linkedRows.map((r) => r.question_id);
  const placedInTextbookSet = new Set();
  for (let i = 0; i < linkedQids.length; i += 300) {
    const { data: tqRows } = await sb
      .from("textbook_question")
      .select("question_id")
      .in("question_id", linkedQids.slice(i, i + 300));
    for (const t of tqRows || []) {
      if (t?.question_id) placedInTextbookSet.add(String(t.question_id).trim());
    }
  }

  let preservedParentQidCount = 0;
  let clearedParentQidCount = 0;
  let clearedParentRelCount = 0;
  let clearedRelatedIdsCount = 0;
  let backfilledDerivTagCount = 0;

  const patches = [];
  for (const r of linkedRows) {
    const p = r.parent_question_id ? parentMap.get(r.parent_question_id) : null;
    const myBook = String(r.book_name || r.source_book_name || "").trim();
    const pBook = String(p?.book_name || p?.source_book_name || "").trim();
    const isExplicitDeriv =
      /TWIN|쌍둥이|SIMILAR|유사/i.test(`${r.derivation_type || ""} ${r.problem_type || ""} ${myBook}`) ||
      /-[TS]\d+(?:\(|$)/i.test(String(r.question_number || ""));
    const needsParentImg =
      !r.image_url &&
      Boolean(p?.image_url) &&
      Boolean(r.image_box && String(r.image_box) !== "{}" && String(r.image_box) !== "null");
    const isSameBookSubproblem =
      !isExplicitDeriv && Number(r.sub_num) > 0 && Boolean(myBook && pBook && myBook === pBook) && placedInTextbookSet.has(r.question_id);

    const preserveParentQid = Boolean(r.parent_question_id && (needsParentImg || isSameBookSubproblem));
    if (preserveParentQid) preservedParentQidCount++;

    const patch = {};
    if (r.parent_question_id !== null && !preserveParentQid) {
      patch.parent_question_id = null;
      clearedParentQidCount++;
    }
    if (r.parent_relations !== null) {
      patch.parent_relations = null;
      clearedParentRelCount++;
    }
    if (r.related_question_ids !== null) {
      patch.related_question_ids = null;
      clearedRelatedIdsCount++;
    }

    // 실제 교재 수록 문항이 아닌 파생 문항인데 교재명에 '추가/쌍둥이/유사' 표기가 없고 derivation_type 도 비어 있었다면,
    // parent_question_id 제거 후 본교재 문항으로 오인되지 않도록 derivation_type='TWIN' 표식 보존
    const looksLikeMainOrWbName =
      /(?:초등|중등|고등)\s*로지카/i.test(myBook) &&
      !/(?:추가|쌍둥이|TWIN|유사|SIMILAR|테스트|평가)/i.test(myBook);
    if (
      (r.parent_question_id || r.parent_relations) &&
      !preserveParentQid &&
      !placedInTextbookSet.has(r.question_id) &&
      looksLikeMainOrWbName &&
      !r.derivation_type
    ) {
      patch.derivation_type = "TWIN";
      backfilledDerivTagCount++;
    }

    if (Object.keys(patch).length > 0) {
      patches.push({ question_id: r.question_id, patch });
    }
  }

  console.log("📊 리셋 대상 집계:");
  console.log(`  - question_db 대상 문항     : ${patches.length.toLocaleString()}건`);
  console.log(`    · parent_question_id 해제 : ${clearedParentQidCount.toLocaleString()}건 (공통지문/이미지 보존: ${preservedParentQidCount}건)`);
  console.log(`    · parent_relations 해제   : ${clearedParentRelCount.toLocaleString()}건`);
  console.log(`    · related_question_ids 해제: ${clearedRelatedIdsCount.toLocaleString()}건`);
  console.log(`    · 파생 표식(derivation_type) 보강: ${backfilledDerivTagCount.toLocaleString()}건`);
  console.log(`  - question_relation 삭제    : ${relRows.length.toLocaleString()}건 (TWIN_OF / SIMILAR_TO 만 삭제, REVISION_OF 보존)`);

  if (DRY_RUN) {
    console.log("✨ --dry-run 완료 (DB 변경 없음)");
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const stampedPath = path.join(BACKUP_DIR, `twin_links_backup_${stamp}.json`);
  const payloadStr = JSON.stringify(
    {
      createdAt: new Date().toISOString(),
      questionDbCount: linkedRows.length,
      questionRelationCount: relRows.length,
      question_db_rows: linkedRows,
      question_relation_rows: relRows,
    },
    null,
    2
  );
  fs.writeFileSync(stampedPath, payloadStr, "utf8");
  fs.writeFileSync(LATEST_TWIN_BACKUP, payloadStr, "utf8");
  console.log(`📦 백업 저장 완료: ${stampedPath}`);

  let updated = 0;
  let failed = 0;
  await runPool(patches, 20, async ({ question_id, patch }) => {
    const { error } = await sb.from("question_db").update(patch).eq("question_id", question_id);
    if (error) {
      failed++;
      console.error(`  ❌ ${question_id}: ${error.message}`);
    } else {
      updated++;
      if (updated % 500 === 0 || updated + failed === patches.length) {
        console.log(`  ⚡ question_db ${updated.toLocaleString()}/${patches.length.toLocaleString()}`);
      }
    }
  });

  if (relRows.length > 0) {
    const { error: delErr } = await sb.from("question_relation").delete().in("relation_type", ["TWIN_OF", "SIMILAR_TO"]);
    if (delErr) {
      console.error("❌ question_relation 삭제 오류:", delErr.message);
    } else {
      console.log(`  🗑️ question_relation TWIN_OF / SIMILAR_TO ${relRows.length.toLocaleString()}건 삭제 완료`);
    }
  }

  const { count: revRemain } = await sb
    .from("question_relation")
    .select("relation_id", { count: "exact", head: true })
    .eq("relation_type", "REVISION_OF");

  console.log(
    `🎉 쌍둥이·유사 고정 연결 리셋 완료 (성공 ${updated.toLocaleString()}, 실패 ${failed}, REVISION_OF 보존 ${revRemain ?? 0}건, ${((Date.now() - t0) / 1000).toFixed(1)}초)`
  );
}

if (ROLLBACK) {
  runRollback().catch((e) => {
    console.error("❌ FATAL:", e);
    process.exit(1);
  });
} else {
  runReset().catch((e) => {
    console.error("❌ FATAL:", e);
    process.exit(1);
  });
}
