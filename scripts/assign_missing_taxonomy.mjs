#!/usr/bin/env node
/**
 * scripts/assign_missing_taxonomy.mjs
 *
 * Supabase `question_db` 미분류 문항(taxonomy_id가 E/M/H 교과 코드가 아닌 활성 문항) 정밀 자동 배정 배치 스크립트
 *
 * 핵심 특징:
 * 1. 초등 1·2학년 Depth 6 구조 완벽 지원:
 *    - 초1·초2는 master_category가 depth5까지 있고, master_item(예: E111-01-01-001)의 depth8이 null이며 depth6에 세부유형명이 저장됨을 정확히 반영
 *    - 초3~중3은 master_category(depth7) -> master_item(depth8) 구조 반영
 *    - normalize.ts의 BOGUS_EMPTY_CATEGORY_IDS 제외 및 단원 계층 보정 동일 적용
 * 2. 2단계 계층형 깔때기(Funnel) + 페이지/단원 주변 문맥 + 실제 이미지 비전(inlineData) 결합:
 *    - Stage 1: 전체 183개 중단원(MacroUnit, E11~M32) 라우팅 (교재명 소프트 학년 힌트 제공하되 선행/융합 문항 타 학년 매핑 허용)
 *    - Stage 2: 후보 단원의 전체 리프(Depth 6 또는 Depth 8) 코드 + 사고력(THK) 정밀 매핑
 *    - image_url 보유 문항은 실제 이미지를 다운로드해 Gemini Vision 멀티모달로 판독
 *    - 짧은 소문항·단원 마무리 성찰 문항·권말 빠른정답 행까지 동일 페이지/직전 문항/참조 쪽수 문맥 자동 주입
 * 3. 안전한 DB 반영 및 동기화:
 *    - 기존 유효한 difficulty, solving_probability, cognitive_level, problem_type, thk_taxonomy_id 보존 (빈 값만 채움)
 *    - taxonomy_id에 잘못 들어가 있던 THK-* 코드는 thk_taxonomy_id로 안전 이관 후 교과 코드 배정
 *    - question_db 업데이트와 동시에 연결된 textbook_question 행도 동기화
 *    - 배치 단위 체크포인트 저장으로 중단 시 100% 이어하기 지원
 *
 * 사용법:
 *   node scripts/assign_missing_taxonomy.mjs --pilot 25          # 다양한 학년/유형 25문항 Dry-run 파일럿 검증 (DB 미반영)
 *   node scripts/assign_missing_taxonomy.mjs --apply             # 전체 미분류 문항 AI 분류 및 Supabase DB 반영
 *   node scripts/assign_missing_taxonomy.mjs --apply --limit 100 # 100문항만 실제 DB 반영 테스트
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

// 1. .env.local 로드
const envPath = path.join(ROOT_DIR, ".env.local");
if (fs.existsSync(envPath)) {
  const envText = fs.readFileSync(envPath, "utf8");
  for (const line of envText.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let val = m[2];
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[m[1]]) process.env[m[1]] = val;
  }
}

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
  console.error("❌ NEXT_PUBLIC_SUPABASE_URL 또는 SUPABASE_SERVICE_ROLE_KEY가 없습니다.");
  process.exit(1);
}
if (!GEMINI_API_KEY) {
  console.error("❌ GEMINI_API_KEY가 없습니다.");
  process.exit(1);
}

// CLI 인자 파싱
const args = process.argv.slice(2);
const hasFlag = (f) => args.includes(f);
const getArgVal = (f, def = null) => {
  const idx = args.indexOf(f);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
};

const IS_APPLY = hasFlag("--apply");
const PILOT_COUNT = getArgVal("--pilot") ? parseInt(getArgVal("--pilot"), 10) : 0;
const LIMIT_COUNT = getArgVal("--limit") ? parseInt(getArgVal("--limit"), 10) : 0;
const INCLUDE_CONFIDENTIAL = hasFlag("--include-confidential");
const CONCURRENCY = parseInt(getArgVal("--concurrency", "4"), 10) || 4;
const PRIMARY_MODEL = getArgVal("--model", "gemini-3.8-flash");
const FALLBACK_MODEL = "gemini-2.5-flash";
const WORK_DIR = getArgVal(
  "--workdir",
  path.join(ROOT_DIR, ".taxonomy_batch_cache")
);

fs.mkdirSync(WORK_DIR, { recursive: true });

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// ============================================================================
// normalize.ts 동일 규칙 (BOGUS_EMPTY_CATEGORY_IDS 및 단원 계층 자동 보정)
// ============================================================================
const BOGUS_EMPTY_CATEGORY_IDS = new Set([
  "E222-03-04",
  "E222-03-09",
  "E223-04-03",
  "E224-05-07",
  "E225-06-04",
  "E226-07-04",
]);

const E222_D4_2 = new Set(["E222-03-05", "E222-03-06", "E222-03-07", "E222-03-08"]);
const E222_D4_3 = new Set(["E222-03-10", "E222-03-11", "E222-03-12"]);
const E223_D4_2 = new Set(["E223-04-04", "E223-04-05", "E223-04-06", "E223-04-07", "E223-04-08", "E223-04-09"]);
const E224_D4_2 = new Set(["E224-05-08", "E224-05-09"]);
const E225_D4_2 = new Set(["E225-06-05", "E225-06-06"]);
const E226_D4_2 = new Set(["E226-07-05", "E226-07-06", "E226-07-07", "E226-07-08"]);

function startsWithAnyPrefix(cid, prefixes) {
  return prefixes.some((p) => cid.startsWith(p));
}

function normalizeMasterCategoryRow(row) {
  if (!row || typeof row !== "object") return row;
  const cid = String(row.category_id || "").trim().toUpperCase();
  if (!cid) return row;

  let d3, d4, d5;
  if (cid === "E114-01-01") {
    d3 = "9까지의 수"; d4 = "9까지의 수"; d5 = "수의 크기 비교하기";
  } else if (cid === "E114-01-02") {
    d3 = "9까지의 수"; d4 = "9까지의 수"; d5 = "9까지 수의 활용";
  } else if (E222_D4_2.has(cid)) d4 = "곱셈구구(2)";
  else if (E222_D4_3.has(cid)) d4 = "곱셈구구(3)";
  else if (E223_D4_2.has(cid)) d4 = "길이의 합과 차 알아보고 어림하기";
  else if (E224_D4_2.has(cid)) d4 = "하루의 시간과 달력 알아보기";
  else if (E225_D4_2.has(cid)) d4 = "표와 그래프의 내용 알아보고 표와 그래프로 나타내기";
  else if (E226_D4_2.has(cid)) d4 = "덧셈표와 곱셈표, 생활에서 규칙 찾기";
  else if (startsWithAnyPrefix(cid, ["E312-01-04-", "E312-01-05-", "E312-01-06-", "E312-01-07-"])) d4 = "평면도형";
  else if (cid.startsWith("E313-03-01-")) { d4 = "나눗셈의 몫 구하기"; d5 = "나눗셈의 활용"; }
  else if (cid.startsWith("E321-04-01-")) { d4 = "곱셈의 활용"; d5 = "곱셈의 활용"; }
  else if (startsWithAnyPrefix(cid, ["E414-01-02-", "E414-01-03-", "E414-01-04-", "E414-01-05-", "E414-01-06-", "E414-01-07-"])) d4 = "평면도형의 이동";
  else if (startsWithAnyPrefix(cid, ["E423-01-06-", "E423-01-07-", "E423-01-08-", "E423-01-09-", "E423-01-10-"])) d4 = "소수의 덧셈과 뺄셈";
  else if (startsWithAnyPrefix(cid, ["E424-02-03-", "E424-02-04-", "E424-02-05-", "E424-02-06-"])) d4 = "사각형";
  else if (startsWithAnyPrefix(cid, ["E522-01-05-", "E522-01-06-", "E522-01-07-"])) d4 = "분수의 곱셈";
  else if (startsWithAnyPrefix(cid, ["E524-01-05-", "E524-01-06-", "E524-01-07-", "E524-01-08-"])) d4 = "소수의 곱셈";
  else if (cid.startsWith("E625-03-01-")) { d4 = "원의 넓이"; d5 = "원의 넓이 구하기"; }
  else if (cid.startsWith("E625-03-02-")) { d4 = "원의 넓이"; d5 = "여러 가지 원의 넓이"; }
  else if (startsWithAnyPrefix(cid, ["M111-01-01-05-", "M111-01-01-06-", "M111-01-01-07-", "M111-01-01-08-", "M111-01-01-09-", "M111-01-01-10-", "M111-01-01-11-", "M111-01-01-12-"])) d5 = "소인수분해";
  else if (startsWithAnyPrefix(cid, ["M112-01-01-52-", "M112-01-01-53-", "M112-01-01-54-"])) d5 = "정수와 유리수";
  else if (cid.startsWith("M221-02-01-")) { d4 = "삼각형의 성질"; d5 = "삼각형의 외심과 내심"; }
  else if (cid.startsWith("M222-02-01-")) { d4 = "도형의 닮음"; d5 = "닮은 도형"; }
  else if (cid.startsWith("M222-02-02-")) { d4 = "도형의 닮음"; d5 = "삼각형의 닮음 조건"; }
  else if (cid.startsWith("M222-04-01-")) { d4 = "닮은 도형의 성질"; d5 = "삼각형의 무게중심"; }
  else if (cid.startsWith("M222-04-02-")) { d4 = "닮은 도형의 넓이와 부피"; d5 = "닮은 도형의 넓이와 부피"; }

  if (d3 === undefined && d4 === undefined && d5 === undefined) return row;
  const next = { ...row };
  if (d3 !== undefined) next.depth3 = d3;
  if (d4 !== undefined) next.depth4 = d4;
  if (d5 !== undefined) next.depth5 = d5;
  return next;
}

function normalizeMasterCategories(rows) {
  const out = [];
  for (const r of rows || []) {
    const cid = String(r?.category_id || "").trim().toUpperCase();
    if (!cid || BOGUS_EMPTY_CATEGORY_IDS.has(cid)) continue;
    out.push(normalizeMasterCategoryRow(r));
  }
  return out;
}

// ============================================================================
// 대외비 가드 & 유틸리티
// ============================================================================
const CONFIDENTIAL_EXAM_REGEX = /(?:입학\s*테스트|진단\s*평가)/i;
function isConfidentialExamText(val) {
  if (!val) return false;
  const s = typeof val === "string" ? val.normalize("NFC") : JSON.stringify(val).normalize("NFC");
  return CONFIDENTIAL_EXAM_REGEX.test(s);
}
function isConfidentialQuestionObj(q) {
  if (!q) return false;
  return (
    isConfidentialExamText(q.source_book_name) ||
    isConfidentialExamText(q.book_name) ||
    isConfidentialExamText(q.pdf_source) ||
    isConfidentialExamText(q.raw_source_tags)
  );
}

function isEMHTaxonomy(tax) {
  const s = String(tax || "").trim();
  return (s >= "E" && s < "F") || (s >= "M" && s < "N") || (s >= "H" && s < "I");
}

function inferTargetGradeCode(explicitGrade, taxonomyId, bookName) {
  const exp = String(explicitGrade ?? "").trim().toUpperCase();
  if (/^(K[67]|E[1-6]|M[1-3]|H[1-3])(?:-[12])?$/.test(exp)) {
    return exp.split("-")[0];
  }
  const tax = String(taxonomyId ?? "").trim().toUpperCase();
  const taxMatch = tax.match(/^([EMH][1-6])/);
  if (taxMatch) return taxMatch[1];

  const b = String(bookName ?? "").trim();
  if (/(6세|K6)/i.test(b)) return "K6";
  if (/(7세|K7|유아)/i.test(b)) return "K7";
  if (/(중등?\s*1|중1|\b7-[1-4]\b|M1)/i.test(b)) return "M1";
  if (/(중등?\s*2|중2|\b8-[1-4]\b|M2)/i.test(b)) return "M2";
  if (/(중등?\s*3|중3|\b9-[1-4]\b|M3)/i.test(b)) return "M3";
  for (let g = 1; g <= 6; g++) {
    const re = new RegExp(`(초등?\\s*${g}|초${g}|\\b${g}-[1-4]\\b|E${g})`, "i");
    if (re.test(b) && !b.includes("중")) return `E${g}`;
  }
  return null;
}

function getAllowedSemesterPrefixesForBook(bookName) {
  const b = String(bookName || "").trim();
  // 1) 문제해결사 pull up 시리즈 (기존 DB 기분류 컨벤션 100% 일치: A=초1~2 Depth6, B=초2~3, C=초3~4)
  if (/pull\s*up\s*A[12]/i.test(b)) return ["E11", "E12", "E21", "E22"];
  if (/pull\s*up\s*B[12]/i.test(b)) return ["E21", "E22", "E31", "E32"];
  if (/pull\s*up\s*C[12]/i.test(b)) return ["E31", "E32", "E41", "E42"];

  // 2) 초등경시 5-1 (기분류 279건 전량 E51)
  if (/초등경시\s*5-1/i.test(b)) return ["E51", "E52"];

  // 3) 학년·학기 명시 평가/교재 (예: 4학년 2학기 MAX 분기평가, 5학년 1학기 PRO 분기평가)
  const mSem = b.match(/([1-6])학년\s*([1-2])학기/);
  if (mSem && !b.includes("중")) {
    const g = mSem[1];
    return [`E${g}1`, `E${g}2`];
  }

  // 4) 초등로지카 MAX / PRO G-Q (기분류 16,000+건 전량 해당 학년 E{G}1, E{G}2만 사용)
  const mLogica = b.match(/초등로지카\s*(?:MAX|PRO)\s*([1-6])-[1-4]/i);
  if (mLogica) {
    const g = mLogica[1];
    return [`E${g}1`, `E${g}2`];
  }

  // 5) 일반 학년 코드 추론 (초1~초6, 중1~중3, 고1~고3)
  const gCode = inferTargetGradeCode(null, null, b);
  if (gCode && /^[EMH][1-6]$/.test(gCode)) {
    return [`${gCode}1`, `${gCode}2`];
  }

  return null; // 제한 없음 (전체 허용)
}

function inferSoftBookGradeHint(bookName) {
  const b = String(bookName || "").trim();
  if (/pull\s*up\s*A1/i.test(b)) return "초등 1~2학년 사고력 수학 (초1·초2 Depth 6 범위 내에서 문제의 수·연산·도형·규칙 개념에 가장 가까운 단원 매핑)";
  if (/pull\s*up\s*A2/i.test(b)) return "초등 1~2학년 사고력 수학 (초1-2~초2-2 Depth 6 범위 중심 매핑)";
  if (/pull\s*up\s*B1/i.test(b)) return "초등 3학년(일부 초2) 사고력 수학 (주 단원: E31~E32, 세 자리 수 기초/□식 등은 E21~E22 가능)";
  if (/pull\s*up\s*B2/i.test(b)) return "초등 3학년(일부 초2) 사고력 수학 (주 단원: E31~E32 및 E21~E22)";
  if (/pull\s*up\s*C1/i.test(b)) return "초등 4학년(일부 초3) 사고력 수학 (주 단원: E41~E42, 기초 나눗셈/분수 등은 E31~E32 가능)";
  if (/pull\s*up\s*C2/i.test(b)) return "초등 4학년(일부 초3) 사고력 수학 (주 단원: E41~E42 및 E31~E32)";
  if (/초등경시\s*5-1/i.test(b)) return "초등 5학년 1학기 경시 수학 (주 단원: E51 중심, 필요 시 E52)";

  const mSem = b.match(/([1-6])학년\s*([1-2])학기/);
  if (mSem) return `초등 ${mSem[1]}학년 ${mSem[2]}학기 평가 (주 단원: E${mSem[1]}${mSem[2]})`;

  const mLogica = b.match(/초등로지카\s*(?:MAX|PRO)\s*([1-6])-([1-4])/i);
  if (mLogica) {
    const g = mLogica[1];
    const q = parseInt(mLogica[2], 10);
    const sem = q <= 2 ? "1" : "2";
    return `초등로지카 ${g}학년 (${g}-${q}, 주 단원: E${g}${sem} 중심 및 같은 학년 E${g}1~E${g}2 범위 내 매핑)`;
  }

  const gCode = inferTargetGradeCode(null, null, b);
  if (gCode) return `대상 학년 코드: ${gCode}`;
  return "문항 본문과 풀이 개념에 가장 정확히 부합하는 학년·단원 선택";
}

function getCleanImageUrl(url) {
  if (!url || url === "null" || url === "undefined") return "";
  let validUrl = String(url).trim();
  if (validUrl.startsWith("[")) {
    try {
      const parsed = JSON.parse(validUrl);
      if (Array.isArray(parsed) && parsed.length > 0) validUrl = String(parsed[0]).trim();
    } catch {}
  }
  validUrl = validUrl
    .replace(/^["']|["']$/g, "")
    .trim()
    .replace(
      /\/storage\/v1\/object\/public\/system_images\/questions\//g,
      "/storage/v1/object/public/question_images/"
    );
  const lower = validUrl.toLowerCase();
  if (
    validUrl &&
    validUrl !== "null" &&
    !lower.startsWith("http") &&
    !lower.startsWith("data:image")
  ) {
    const cleanPath = validUrl
      .replace(/^\/+/, "")
      .replace(/^(?:system_images\/questions\/|question_images\/|questions\/)/, "");
    validUrl = `${SUPABASE_URL}/storage/v1/object/public/question_images/${cleanPath}`;
  }
  return validUrl;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function truncate(s, maxLen = 280) {
  if (!s) return "";
  const t = String(s).replace(/\s+/g, " ").trim();
  return t.length > maxLen ? t.slice(0, maxLen) + "…" : t;
}

// ============================================================================
// Supabase 고속 로더
// ============================================================================
async function fetchAllOrdered(table, selectCols, orderCol) {
  const step = 1000;
  const all = [];
  let cursor = null;
  while (true) {
    let q = supabase.from(table).select(selectCols).order(orderCol, { ascending: true }).limit(step);
    if (cursor !== null) q = q.gt(orderCol, cursor);
    const { data, error } = await q;
    if (error) throw new Error(`[${table}] 조회 실패: ${error.message}`);
    if (!data || data.length === 0) break;
    all.push(...data);
    if (data.length < step) break;
    cursor = data[data.length - 1][orderCol];
  }
  return all;
}

const UUID_SHARDS = [
  [null, "20000000-0000-0000-0000-000000000000"],
  ["20000000-0000-0000-0000-000000000000", "40000000-0000-0000-0000-000000000000"],
  ["40000000-0000-0000-0000-000000000000", "60000000-0000-0000-0000-000000000000"],
  ["60000000-0000-0000-0000-000000000000", "80000000-0000-0000-0000-000000000000"],
  ["80000000-0000-0000-0000-000000000000", "a0000000-0000-0000-0000-000000000000"],
  ["a0000000-0000-0000-0000-000000000000", "c0000000-0000-0000-0000-000000000000"],
  ["c0000000-0000-0000-0000-000000000000", "e0000000-0000-0000-0000-000000000000"],
  ["e0000000-0000-0000-0000-000000000000", null],
];

async function fetchQuestionDbShards(selectCols) {
  const step = 1000;
  const shardResults = await Promise.all(
    UUID_SHARDS.map(async ([lo, hi]) => {
      const rows = [];
      let cursor = null;
      while (true) {
        let lastErr = null;
        let pageData = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          let q = supabase
            .from("question_db")
            .select(selectCols)
            .order("question_id", { ascending: true })
            .limit(step);
          if (cursor !== null) q = q.gt("question_id", cursor);
          else if (lo !== null) q = q.gte("question_id", lo);
          if (hi !== null) q = q.lt("question_id", hi);
          const { data, error } = await q;
          if (!error && data) {
            pageData = data;
            lastErr = null;
            break;
          }
          lastErr = error;
          await sleep(200 * attempt);
        }
        if (lastErr || !pageData) {
          throw new Error(`question_db 샤드 조회 실패: ${lastErr?.message || "unknown"}`);
        }
        if (pageData.length === 0) break;
        rows.push(...pageData);
        if (pageData.length < step) break;
        cursor = String(pageData[pageData.length - 1].question_id);
      }
      return rows;
    })
  );
  return shardResults.flat();
}

// ============================================================================
// 마스터 분류 인덱스 구축 (초1·초2 Depth 6 + 초3~중3 Depth 8 통합 리프 트리)
// ============================================================================
function buildTaxonomyIndex(rawCats, rawItems, rawThks) {
  const cats = normalizeMasterCategories(rawCats);
  const catByUpper = new Map();
  for (const c of cats) {
    const cid = String(c.category_id || "").trim();
    if (!cid) continue;
    const upper = cid.toUpperCase();
    if (!catByUpper.has(upper)) catByUpper.set(upper, c);
  }

  const itemByUpper = new Map();
  const itemsByCatUpper = new Map();
  for (const it of rawItems || []) {
    const iid = String(it.item_id || "").trim();
    const cid = String(it.category_id || "").trim();
    if (!iid || !cid) continue;
    const iUpper = iid.toUpperCase();
    const cUpper = cid.toUpperCase();
    if (!catByUpper.has(cUpper)) continue; // BOGUS 제외된 카테고리 하위 무시
    if (itemByUpper.has(iUpper)) continue;

    // 🌟 초1·초2는 depth8이 null이고 depth6에 세부유형명이 들어 있음!
    const leafLabel = String(it.depth8 || it.depth6 || it.type || "기본 세부유형").trim();
    const isDepth6Leaf = !it.depth8 && Boolean(it.depth6);

    const normItem = {
      item_id: iid,
      category_id: catByUpper.get(cUpper).category_id,
      leafLabel,
      isDepth6Leaf,
    };
    itemByUpper.set(iUpper, normItem);
    if (!itemsByCatUpper.has(cUpper)) itemsByCatUpper.set(cUpper, []);
    itemsByCatUpper.get(cUpper).push(normItem);
  }

  // Leaf 코드 정식 매핑 사전 (유효한 모든 배정 가능 코드)
  // key: upper code -> { code, category_id, leafName, fullPath, isDepth6Leaf }
  const assignableLeafByUpper = new Map();
  for (const [cUpper, c] of catByUpper.entries()) {
    const children = itemsByCatUpper.get(cUpper) || [];
    const catPathParts = [c.depth1, c.depth2, c.depth3, c.depth4, c.depth5, c.depth6, c.depth7].filter(Boolean);
    if (children.length > 0) {
      for (const ch of children) {
        assignableLeafByUpper.set(ch.item_id.toUpperCase(), {
          code: ch.item_id,
          category_id: c.category_id,
          leafName: ch.leafLabel,
          fullPath: [...catPathParts, ch.leafLabel].join(" > "),
          isDepth6Leaf: ch.isDepth6Leaf,
        });
      }
    } else {
      const leafName = String(c.depth7 || c.depth6 || c.depth5 || c.depth4 || c.depth3 || c.category_id).trim();
      assignableLeafByUpper.set(cUpper, {
        code: c.category_id,
        category_id: c.category_id,
        leafName,
        fullPath: catPathParts.join(" > "),
        isDepth6Leaf: !c.depth7,
      });
    }
  }

  // MacroUnits (183개 중단원 버킷) 구축
  const macroMap = new Map();
  let unitSeq = 1;
  for (const [cUpper, c] of catByUpper.entries()) {
    if (!c.depth1 || !c.depth2 || !c.depth3) continue;
    const d4 = c.depth4 || c.depth3;
    const sig = `${c.depth1}||${c.depth2}||${c.depth3}||${d4}`;
    let bucket = macroMap.get(sig);
    if (!bucket) {
      const samplePrefix = c.category_id.slice(0, 3).toUpperCase();
      bucket = {
        unitKey: `U${String(unitSeq++).padStart(3, "0")}`,
        semesterPrefix: samplePrefix,
        depth1: c.depth1,
        depth2: c.depth2,
        depth3: c.depth3,
        depth4: d4,
        categoryUppers: [],
        sampleTopics: new Set(),
        leafCount: 0,
      };
      macroMap.set(sig, bucket);
    }
    bucket.categoryUppers.push(cUpper);
    const topicHint = String(c.depth5 || c.depth6 || "").trim();
    if (topicHint && bucket.sampleTopics.size < 5) bucket.sampleTopics.add(topicHint);
    const ch = itemsByCatUpper.get(cUpper) || [];
    bucket.leafCount += Math.max(1, ch.length);
  }

  const macroUnits = Array.from(macroMap.values());
  const macroByKey = new Map(macroUnits.map((u) => [u.unitKey, u]));

  const macroGuideText = macroUnits
    .map((u) => {
      const topics = Array.from(u.sampleTopics).join(", ");
      return `${u.unitKey} [${u.semesterPrefix}]: ${u.depth1} > ${u.depth2} > ${u.depth3} > ${u.depth4}${topics ? ` (${topics})` : ""}`;
    })
    .join("\n");

  // 사고력(THK) 인덱스
  const thkByUpper = new Map();
  const activeThks = (rawThks || []).filter((t) => t.is_active !== false);
  for (const t of activeThks) {
    const tid = String(t.category_id || "").trim();
    if (!tid) continue;
    const fp =
      String(t.full_path || "").trim() ||
      [t.depth1, t.depth2, t.depth3].filter(Boolean).join(" > ");
    thkByUpper.set(tid.toUpperCase(), {
      category_id: tid,
      leafName: String(t.depth3 || t.depth2 || fp).trim(),
      fullPath: fp,
    });
  }
  const thkGuideText = Array.from(thkByUpper.values())
    .map((t) => `${t.category_id}: ${t.fullPath}`)
    .join("\n");

  return {
    catByUpper,
    itemByUpper,
    itemsByCatUpper,
    assignableLeafByUpper,
    macroUnits,
    macroByKey,
    macroGuideText,
    thkByUpper,
    thkGuideText,
  };
}

// 후보 MacroUnit 집합으로부터 Stage 2 프롬프트용 리프 코드 가이드 생성 (초1·2 Depth 6 & 초3+ Depth 8 자동 분기)
function buildCandidateLeafGuide(taxIndex, unitKeys) {
  const lines = [];
  const allowedLeafUppers = new Set();

  for (const uk of unitKeys) {
    const bucket = taxIndex.macroByKey.get(uk);
    if (!bucket) continue;
    lines.push(`## [${bucket.unitKey}] ${bucket.depth1} > ${bucket.depth2} > ${bucket.depth3} > ${bucket.depth4}`);

    for (const cUpper of bucket.categoryUppers) {
      const cat = taxIndex.catByUpper.get(cUpper);
      if (!cat) continue;
      const children = taxIndex.itemsByCatUpper.get(cUpper) || [];

      // 초1·초2: cat은 depth5까지 있고, child.leafLabel이 depth6임!
      // 초3~중3: cat은 depth5 > depth6 > depth7까지 있고, child.leafLabel이 depth8임!
      const subHeaderParts = [cat.depth5, cat.depth6, cat.depth7].filter(Boolean);
      const subHeader = subHeaderParts.join(" > ") || cat.depth4 || cat.depth3;

      if (children.length === 0) {
        lines.push(`  - ${cat.category_id}: ${subHeader}`);
        allowedLeafUppers.add(cat.category_id.toUpperCase());
      } else {
        lines.push(`  [${subHeader}]`);
        for (const ch of children) {
          lines.push(`    - ${ch.item_id}: ${ch.leafLabel}`);
          allowedLeafUppers.add(ch.item_id.toUpperCase());
        }
      }
    }
  }

  return { guideText: lines.join("\n"), allowedLeafUppers };
}

// ============================================================================
// 문항 정렬 및 주변 문맥(동일 페이지 / 직전 문항 / 참조 쪽수) 보강기
// ============================================================================
function parsePageNum(q) {
  const p1 = parseInt(String(q.final_printed_page || ""), 10);
  if (!isNaN(p1) && p1 > 0) return p1;
  const p2 = parseInt(String(q.detected_page_num || ""), 10);
  if (!isNaN(p2) && p2 > 0) return p2;
  return 99999;
}

function sortBookQuestions(list) {
  return [...list].sort((a, b) => {
    const pa = parsePageNum(a);
    const pb = parsePageNum(b);
    if (pa !== pb) return pa - pb;
    const qa = String(a.question_number || "");
    const qb = String(b.question_number || "");
    const cmp = qa.localeCompare(qb, "ko", { numeric: true });
    if (cmp !== 0) return cmp;
    const sa = Number(a.sub_num || 0) - Number(b.sub_num || 0);
    if (sa !== 0) return sa;
    return Number(a.sub_sub_num || 0) - Number(b.sub_sub_num || 0);
  });
}

function buildContextMapForTargets(targets, allRows) {
  const targetBooks = new Set(
    targets.map((q) => String(q.book_name || q.source_book_name || q.pdf_source || "").trim())
  );

  const byBook = new Map();
  for (const r of allRows) {
    if (r.is_hidden === true || r.is_hidden === "Y" || r.is_hidden === "true") continue;
    const b = String(r.book_name || r.source_book_name || r.pdf_source || "").trim();
    if (!targetBooks.has(b)) continue;
    if (!byBook.has(b)) byBook.set(b, []);
    byBook.get(b).push(r);
  }

  const sortedByBook = new Map();
  const byBookAndPage = new Map();
  for (const [b, list] of byBook.entries()) {
    const sorted = sortBookQuestions(list);
    sortedByBook.set(b, sorted);
    const pMap = new Map();
    for (const r of sorted) {
      const p = parsePageNum(r);
      if (!pMap.has(p)) pMap.set(p, []);
      pMap.get(p).push(r);
    }
    byBookAndPage.set(b, pMap);
  }

  const reflectionRe = /(인상적인 내용|고른 이유는 무엇|잊지 않아야 할 것|느낀 점|스스로 평가|단원을 마치며)/;
  const contextByQid = new Map();

  for (const q of targets) {
    const b = String(q.book_name || q.source_book_name || q.pdf_source || "").trim();
    const sorted = sortedByBook.get(b) || [];
    const pMap = byBookAndPage.get(b) || new Map();
    const myPage = parsePageNum(q);
    const qText = String(q.question || "").trim();

    const isPullUpTail =
      /pull\s*up/i.test(b) &&
      ((/③권/.test(b) && myPage >= 118) || (!/③권/.test(b) && myPage >= 133));
    const isShort = qText.length < 40;
    const isReflection = reflectionRe.test(qText);

    const ctxHints = [];

    if (isShort || isReflection || isPullUpTail) {
      // 1) 같은 페이지 주변 문항 힌트
      const samePage = pMap.get(myPage) || [];
      const myPageIdx = samePage.findIndex((x) => x.question_id === q.question_id);
      const pageWindow = samePage
        .filter((x, idx) => x.question_id !== q.question_id && Math.abs(idx - (myPageIdx >= 0 ? myPageIdx : 0)) <= 4)
        .slice(0, 4);

      if (pageWindow.length > 0) {
        const pwStr = pageWindow
          .map((x) => {
            const taxNote = isEMHTaxonomy(x.taxonomy_id) ? ` [기분류:${x.taxonomy_id}]` : "";
            return `#${x.question_number || ""}(${x.sub_num || 0})${taxNote}: ${truncate(x.question, 110)}`;
          })
          .join(" / ");
        ctxHints.push(`동일 페이지(${myPage}쪽) 인접 항목: ${pwStr}`);
      }

      // 2) 만약 본문이나 같은 페이지 항목에 'XX쪽' 또는 'XX~YY쪽' 참조가 있으면 해당 본문 페이지 실제 문제 첨부!
      const combinedPageText = [qText, ...samePage.map((x) => String(x.question || ""))].join(" ");
      const pageRefMatches = [...combinedPageText.matchAll(/(\d{1,3})(?:\s*[~-]\s*(\d{1,3}))?\s*쪽/g)];
      if (pageRefMatches.length > 0) {
        // 내 직전 위치에 가장 가까운 쪽수 참조 또는 본문 직접 쪽수 참조 우선
        const directMatch = qText.match(/(\d{1,3})(?:\s*[~-]\s*(\d{1,3}))?\s*쪽/);
        const chosen = directMatch || pageRefMatches[0];
        const refP = parseInt(chosen[1], 10);
        if (!isNaN(refP) && refP > 0 && refP !== myPage) {
          const refQuestions = (pMap.get(refP) || pMap.get(refP + 1) || []).slice(0, 3);
          if (refQuestions.length > 0) {
            const refStr = refQuestions
              .map((rx) => {
                const tNote = isEMHTaxonomy(rx.taxonomy_id) ? `[기분류:${rx.taxonomy_id}] ` : "";
                return `${tNote}${truncate(rx.question, 140)}`;
              })
              .join(" | ");
            ctxHints.push(`참조 본문(${refP}쪽) 실제 문항: ${refStr}`);
          }
        }
      }

      // 3) 직전 페이지/단원 문맥 (단원 마무리 성찰 질문이거나 짧은 소문항일 때 매우 결정적!)
      const myBookIdx = sorted.findIndex((x) => x.question_id === q.question_id);
      if (myBookIdx > 0) {
        const prevReal = [];
        for (let k = myBookIdx - 1; k >= 0 && prevReal.length < 3; k--) {
          const cand = sorted[k];
          const cText = String(cand.question || "").trim();
          if (cText.length >= 20 && !reflectionRe.test(cText)) {
            prevReal.push(cand);
          }
        }
        if (prevReal.length > 0) {
          const prevStr = prevReal
            .map((px) => {
              const tNote = isEMHTaxonomy(px.taxonomy_id)
                ? `[기분류:${px.taxonomy_id} ${px.taxonomy_name || ""}] `
                : "";
              return `(p.${parsePageNum(px)}) ${tNote}${truncate(px.question, 120)}`;
            })
            .join(" / ");
          ctxHints.push(`직전 본문 문항 문맥: ${prevStr}`);
        }
      }
    }

    if (ctxHints.length === 0 && myPage < 99999) {
      // 일반 문항이라도 같은 페이지 또는 인접 페이지(±2쪽)에 이미 분류된 문항이 있으면 단원 일관성을 위해 참고 코드 첨부!
      const nearbyClassified = [];
      for (let dp = 0; dp <= 2 && nearbyClassified.length < 3; dp++) {
        const candidates = [
          ...(pMap.get(myPage - dp) || []),
          ...(dp > 0 ? pMap.get(myPage + dp) || [] : []),
        ];
        for (const c of candidates) {
          if (c.question_id === q.question_id) continue;
          if (isEMHTaxonomy(c.taxonomy_id)) {
            nearbyClassified.push(`p.${parsePageNum(c)} ${c.taxonomy_id}(${c.taxonomy_name || ""})`);
            if (nearbyClassified.length >= 3) break;
          }
        }
      }
      if (nearbyClassified.length > 0) {
        ctxHints.push(`인접 페이지 기분류 단원 참고: ${nearbyClassified.join(" | ")}`);
      }
    }

    if (ctxHints.length > 0) {
      contextByQid.set(q.question_id, ctxHints.join("\n"));
    }
  }

  return contextByQid;
}

// ============================================================================
// 이미지 다운로더 캐시 (image_url 보유 문항 비전 판독용)
// ============================================================================
const imageMemoryCache = new Map();

async function fetchImageInlinePart(rawImageUrl) {
  const cleanUrl = getCleanImageUrl(rawImageUrl);
  if (!cleanUrl) return null;
  if (imageMemoryCache.has(cleanUrl)) return imageMemoryCache.get(cleanUrl);

  try {
    const res = await fetch(cleanUrl, { signal: AbortSignal.timeout(12000) });
    if (!res.ok) {
      imageMemoryCache.set(cleanUrl, null);
      return null;
    }
    const contentType = res.headers.get("content-type") || "image/png";
    const mimeType = contentType.split(";")[0].trim() || "image/png";
    if (!mimeType.startsWith("image/")) {
      imageMemoryCache.set(cleanUrl, null);
      return null;
    }
    const arrayBuf = await res.arrayBuffer();
    if (arrayBuf.byteLength === 0 || arrayBuf.byteLength > 8 * 1024 * 1024) {
      imageMemoryCache.set(cleanUrl, null);
      return null;
    }
    const b64 = Buffer.from(arrayBuf).toString("base64");
    const part = { inlineData: { mimeType, data: b64 } };
    imageMemoryCache.set(cleanUrl, part);
    return part;
  } catch {
    imageMemoryCache.set(cleanUrl, null);
    return null;
  }
}

// ============================================================================
// Gemini REST 호출기 (JSON 스키마 강제 + 재시도 + 폴백 + 토큰 사용량 집계)
// ============================================================================
const tokenStats = {
  calls: 0,
  promptTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
  thoughtTokens: 0,
};

function safeParseJson(rawText) {
  let text = String(rawText || "").trim();
  if (text.startsWith("```")) {
    text = text.replace(/^`{3}(?:json)?\s*/i, "").replace(/\s*`{3}$/, "");
  }
  try {
    return JSON.parse(text);
  } catch {
    const repaired = text
      .replace(/\\(?!["\\/bfnrtu])/g, "\\\\")
      .replace(/,\s*([\]}])/g, "$1")
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
    return JSON.parse(repaired);
  }
}

async function callGeminiJson({
  model = PRIMARY_MODEL,
  parts,
  responseSchema,
  thinkingLevel = "LOW",
  maxOutputTokens = 16384,
}) {
  let activeModel = model;
  const modes = ["LEVEL", "BUDGET", "NONE"];
  let modeIdx = 0;

  for (let attempt = 1; attempt <= 5; attempt++) {
    const mode = modes[Math.min(modeIdx, modes.length - 1)];
    const generationConfig = {
      responseMimeType: "application/json",
      maxOutputTokens,
      temperature: 0.1,
    };
    if (responseSchema) generationConfig.responseSchema = responseSchema;
    if (mode === "LEVEL") {
      generationConfig.thinkingConfig = { thinkingLevel };
    } else if (mode === "BUDGET") {
      generationConfig.thinkingConfig = {
        thinkingBudget: thinkingLevel === "MINIMAL" ? 0 : 1024,
      };
    }

    try {
      const res = await fetch(
        `${GEMINI_API_BASE}/models/${activeModel}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": GEMINI_API_KEY,
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig,
          }),
          signal: AbortSignal.timeout(120000),
        }
      );

      const rawJson = await res.json().catch(() => ({}));
      if (res.ok) {
        const u = rawJson?.usageMetadata || {};
        tokenStats.calls++;
        tokenStats.promptTokens += Number(u.promptTokenCount || 0);
        tokenStats.cachedTokens += Number(u.cachedContentTokenCount || 0);
        tokenStats.outputTokens += Number(u.candidatesTokenCount || 0);
        tokenStats.thoughtTokens += Number(u.thoughtsTokenCount || 0);

        const candParts = rawJson?.candidates?.[0]?.content?.parts || [];
        const nonThought = candParts
          .filter((p) => !p?.thought && typeof p?.text === "string")
          .map((p) => p.text);
        const text =
          nonThought.length > 0
            ? nonThought.join("")
            : candParts
                .filter((p) => typeof p?.text === "string")
                .map((p) => p.text)
                .join("");
        return safeParseJson(text);
      }

      const errMsg = String(rawJson?.error?.message || `HTTP ${res.status}`);
      if (res.status === 404 && activeModel !== FALLBACK_MODEL) {
        activeModel = FALLBACK_MODEL;
        modeIdx = 0;
        continue;
      }
      if (res.status === 400 && /thinking/i.test(errMsg) && modeIdx < modes.length - 1) {
        modeIdx++;
        attempt--;
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        await sleep(2500 * attempt);
        continue;
      }
      throw new Error(`[${res.status}] ${errMsg}`);
    } catch (err) {
      if (attempt === 5) throw err;
      await sleep(2000 * attempt);
    }
  }
  throw new Error("Gemini API 최대 재시도 초과");
}

// ============================================================================
// Stage 1 (중단원 라우팅) & Stage 2 (Depth 6 / Depth 8 정밀 배정)
// ============================================================================
function buildQuestionPromptItem(q, neighborCtx) {
  const book = String(q.book_name || q.source_book_name || q.pdf_source || "").trim();
  const solParts = [q.step_1_concept, q.step_2_approach, q.step_3_process, q.explanation, q.solution]
    .filter((x) => x && String(x).trim())
    .map((x) => truncate(x, 180));

  const obj = {
    question_id: q.question_id,
    book,
    page: parsePageNum(q) === 99999 ? null : parsePageNum(q),
    q_num: `${q.question_number || ""}${q.sub_num ? `(${q.sub_num})` : ""}`,
    question: truncate(q.question, 900),
  };
  if (q.question_2 && String(q.question_2).trim()) obj.question_2 = truncate(q.question_2, 300);
  if (q.visual_desc && String(q.visual_desc).trim()) obj.visual_desc = truncate(q.visual_desc, 300);
  if (q.options) obj.options = truncate(typeof q.options === "string" ? q.options : JSON.stringify(q.options), 220);
  if (q.answer && String(q.answer).trim()) obj.answer = truncate(q.answer, 120);
  if (solParts.length > 0) obj.solution_hint = truncate(solParts.join(" "), 260);
  if (isEMHTaxonomy(q.taxonomy_id) === false && q.taxonomy_id && String(q.taxonomy_id).toUpperCase().startsWith("THK-")) {
    obj.existing_thinking_topic = `${q.taxonomy_id} (${q.taxonomy_name || ""})`;
  } else if (q.thk_taxonomy_id) {
    obj.existing_thinking_topic = `${q.thk_taxonomy_id} (${q.thk_taxonomy_name || ""})`;
  }
  if (neighborCtx) obj.context_hint = neighborCtx;
  return obj;
}

async function buildMultimodalPartsForBatch(batchQuestions, promptText, attachImages) {
  if (!attachImages) return [{ text: promptText }];

  const parts = [{ text: promptText }];
  for (const q of batchQuestions) {
    if (q.image_url && String(q.image_url).trim() && String(q.image_url) !== "null") {
      const imgPart = await fetchImageInlinePart(q.image_url);
      if (imgPart) {
        parts.push({ text: `\n[첨부 이미지 — question_id: ${q.question_id}]` });
        parts.push(imgPart);
      }
    }
  }
  return parts;
}

async function runStage1MacroRouting(batch, taxIndex, contextByQid) {
  const sampleBook = String(batch[0]?.book_name || batch[0]?.source_book_name || batch[0]?.pdf_source || "").trim();
  const gradeHint = inferSoftBookGradeHint(sampleBook);
  const allowedPrefixes = getAllowedSemesterPrefixesForBook(sampleBook);
  const candidateMacros =
    allowedPrefixes && allowedPrefixes.length > 0
      ? taxIndex.macroUnits.filter((u) => allowedPrefixes.includes(u.semesterPrefix))
      : taxIndex.macroUnits;
  const activeMacros = candidateMacros.length > 0 ? candidateMacros : taxIndex.macroUnits;
  const allowedUnitKeySet = new Set(activeMacros.map((u) => u.unitKey));
  const macroGuideBlock = activeMacros
    .map((u) => {
      const topics = Array.from(u.sampleTopics).join(", ");
      return `${u.unitKey} [${u.semesterPrefix}]: ${u.depth1} > ${u.depth2} > ${u.depth3} > ${u.depth4}${topics ? ` (${topics})` : ""}`;
    })
    .join("\n");

  const hasAnyImage = batch.some((q) => q.image_url && String(q.image_url).trim() && String(q.image_url) !== "null");

  const itemsPayload = batch.map((q) => buildQuestionPromptItem(q, contextByQid.get(q.question_id)));

  const prompt = `당신은 대한민국 초·중등 수학 교육과정 정밀 분류 라우터입니다.
아래 [허용 단원 목록]에서 각 문항이 속할 가능성이 가장 높은 단원 코드(unitKey)를 **정확도 순으로 3개씩** 고르십시오.

### [교재 배경 및 학년 가드레일]
- 교재명: ${sampleBook || "(미상)"}
- 학년 기준: ${gradeHint}
- 주의: 사고력/경시 문항(경우의 수, 복면산, 수열·규칙, 도형 퍼즐, 논리 추론 등)도 반드시 아래 허용된 학년 범위 내의 교과 단원 중 가장 밀접한 단원(수, 덧뺄셈/곱셈/나눗셈 활용, 길이/시각, 도형, 규칙 찾기, 자료와 가능성 등)으로 매핑하십시오.
- 단원 마무리 성찰 질문이나 권말 정답 요약 행은 \`context_hint\`(직전 본문 문항/참조 쪽수 문항)의 수학 단원을 따르십시오.
- 첨부 이미지가 있는 문항은 도형·각도·표·그림을 직접 판독하여 단원을 결정하십시오.

### [허용 단원 목록]
${macroGuideBlock}

### [라우팅할 문항 목록]
${JSON.stringify(itemsPayload)}`;

  const schema = {
    type: "ARRAY",
    items: {
      type: "OBJECT",
      properties: {
        question_id: { type: "STRING" },
        unit_keys: { type: "ARRAY", items: { type: "STRING" } },
      },
      required: ["question_id", "unit_keys"],
    },
  };

  const parts = await buildMultimodalPartsForBatch(batch, prompt, hasAnyImage);
  const res = await callGeminiJson({
    parts,
    responseSchema: schema,
    thinkingLevel: "LOW",
  });

  const outMap = new Map();
  if (Array.isArray(res)) {
    for (const r of res) {
      const qid = String(r?.question_id || "").trim();
      if (!qid) continue;
      const validKeys = (r.unit_keys || [])
        .map((k) => String(k || "").trim().toUpperCase())
        .filter((k) => allowedUnitKeySet.has(k));
      if (validKeys.length > 0) outMap.set(qid, validKeys.slice(0, 4));
    }
  }

  const fallbackKeys = activeMacros.slice(0, 5).map((u) => u.unitKey);

  for (const q of batch) {
    if (!outMap.has(q.question_id)) {
      outMap.set(q.question_id, fallbackKeys.length > 0 ? fallbackKeys : ["U001", "U002", "U003"]);
    }
  }
  return outMap;
}

async function runStage2LeafClassification(subBatch, unionUnitKeys, taxIndex, contextByQid, isRetry = false) {
  const sampleBook = String(subBatch[0]?.book_name || subBatch[0]?.source_book_name || subBatch[0]?.pdf_source || "").trim();
  const gradeHint = inferSoftBookGradeHint(sampleBook);
  const hasAnyImage = subBatch.some((q) => q.image_url && String(q.image_url).trim() && String(q.image_url) !== "null");

  const { guideText } = buildCandidateLeafGuide(taxIndex, unionUnitKeys);
  const itemsPayload = subBatch.map((q) => buildQuestionPromptItem(q, contextByQid.get(q.question_id)));

  const prompt = `당신은 대한민국 수학 교재 집필팀의 세부유형 정밀 분류 전문가입니다.
각 문항을 분석하여 아래 [교과 세부유형 후보 목록]에 나열된 **정확한 리프 코드(\`- 코드: 설명\` 줄의 하이픈 뒤 코드)** 중 가장 알맞은 1개를 \`taxonomy_id\`로 배정하십시오.

### [필수 규칙 — 초등 저학년 Depth 6 & 초3 이상 Depth 8 구조 주의!]
1. **초등 1~2학년(\`E11*\`, \`E12*\`, \`E21*\`, \`E22*\`)은 Depth 6 체계**이므로 \`E111-01-01-001\`처럼 4마디 코드가 최종 리프 코드입니다.
2. **초등 3학년~중학교 3학년(\`E31*\`~\`M32*\`)은 Depth 8 체계**이므로 \`E311-01-01-01-01-001\`처럼 6마디 코드가 최종 리프 코드입니다.
3. 절대 목록에 없는 코드를 지어내거나 상위 헤더 코드를 쓰지 말고, 반드시 아래 후보 목록에서 \`- 코드: 설명\`으로 제시된 코드만 그대로 선택하십시오. ("NONE", "미분류", "N/A" 반환 절대 금지 — 성찰 문항이나 짧은 항목도 \`context_hint\`의 단원 핵심 유형 코드로 배정하십시오.)
4. 사고력·퍼즐·문장제 추론 요소가 있는 문항은 [사고력(THK) 분류표]에서 가장 적합한 \`thk_taxonomy_id\`(\`THK-XX-XX-XX\`)를 고르고, 단순 교과 연산이면 빈 문자열 \`""\`로 두십시오.
5. 교재 배경 참고: ${sampleBook} (${gradeHint})

### [교과 세부유형 후보 목록]
${guideText}

### [사고력(THK) 분류표]
${taxIndex.thkGuideText}

### [부가 메타 기준]
- difficulty: "최하", "하", "중", "상", "최상" 중 택 1
- cognitive_level: "이해 및 연산", "적용 및 응용", "추론 및 문제 해결" 중 택 1
- problem_type: "MULTIPLE_CHOICE"(객관식 선지 ①~⑤), "SUBJECTIVE"(단답/빈칸형), "DESCRIPTIVE"(서술/설명형) 중 택 1
- solving_probability: 15~95 사이 정수 (최상 15~30, 상 31~50, 중 51~70, 하 71~85, 최하 86~95)
- confidence: 0.0 ~ 1.0 사이 분류 확신도

### [분류할 대상 문항]
${JSON.stringify(itemsPayload)}`;

  const schema = {
    type: "ARRAY",
    items: {
      type: "OBJECT",
      properties: {
        question_id: { type: "STRING" },
        taxonomy_id: { type: "STRING" },
        sub_taxonomy_id: { type: "STRING" },
        thk_taxonomy_id: { type: "STRING" },
        difficulty: { type: "STRING", enum: ["최하", "하", "중", "상", "최상"] },
        cognitive_level: { type: "STRING", enum: ["이해 및 연산", "적용 및 응용", "추론 및 문제 해결"] },
        problem_type: { type: "STRING", enum: ["MULTIPLE_CHOICE", "SUBJECTIVE", "DESCRIPTIVE"] },
        solving_probability: { type: "INTEGER" },
        confidence: { type: "NUMBER" },
      },
      required: [
        "question_id",
        "taxonomy_id",
        "thk_taxonomy_id",
        "difficulty",
        "cognitive_level",
        "problem_type",
        "solving_probability",
        "confidence",
      ],
    },
  };

  const parts = await buildMultimodalPartsForBatch(subBatch, prompt, hasAnyImage);
  const res = await callGeminiJson({
    parts,
    responseSchema: schema,
    thinkingLevel: isRetry ? "MEDIUM" : "LOW",
  });

  return Array.isArray(res) ? res : [];
}

// 반환된 코드를 정규화하고 마스터 리프 코드로 해석 (혹시 상위 category_id를 반환한 경우 첫 번째 리프로 안전 보정)
function resolveLeafCode(rawCode, taxIndex) {
  if (!rawCode) return null;
  const tok = String(rawCode).trim().split(/[\s:()\[\]]+/)[0].trim().toUpperCase();
  if (!tok || ["NONE", "NULL", "미분류", "N/A", "-"].includes(tok)) return null;

  if (taxIndex.assignableLeafByUpper.has(tok)) {
    return taxIndex.assignableLeafByUpper.get(tok);
  }
  // 만약 상위 category_id를 반환했다면 해당 카테고리의 첫 번째 master_item 리프로 보정
  if (taxIndex.catByUpper.has(tok)) {
    const children = taxIndex.itemsByCatUpper.get(tok) || [];
    if (children.length > 0) {
      return taxIndex.assignableLeafByUpper.get(children[0].item_id.toUpperCase()) || null;
    }
  }
  // 마지막 -001 등 번호 오타로 매칭 실패 시 상위 카테고리 탐색
  if (/-\d{3}$/.test(tok)) {
    const parentUpper = tok.slice(0, -4);
    if (taxIndex.catByUpper.has(parentUpper)) {
      const children = taxIndex.itemsByCatUpper.get(parentUpper) || [];
      if (children.length > 0) {
        return taxIndex.assignableLeafByUpper.get(children[0].item_id.toUpperCase()) || null;
      }
    }
  }
  return null;
}

function resolveThkCode(rawCode, taxIndex) {
  if (!rawCode) return null;
  const m = String(rawCode).match(/THK-\d{2}(?:-\d{2}){0,2}/i);
  if (!m) return null;
  const up = m[0].toUpperCase();
  return taxIndex.thkByUpper.get(up) || null;
}

// 한 배치(동일 교재 10~18문항)를 Stage 1 -> Stage 2 -> 검증 재시도까지 완주
async function classifyQuestionBatch(batch, taxIndex, contextByQid) {
  const stage1Map = await runStage1MacroRouting(batch, taxIndex, contextByQid);

  // unionUnitKeys의 총 리프 개수가 너무 커지지 않도록(~650개 이하) Stage 2 서브배치로 분할
  const subBatches = [];
  let curQs = [];
  let curUnits = new Set();
  let curLeafCount = 0;

  for (const q of batch) {
    const uks = stage1Map.get(q.question_id) || [];
    let addedLeaves = 0;
    for (const uk of uks) {
      if (!curUnits.has(uk)) {
        addedLeaves += taxIndex.macroByKey.get(uk)?.leafCount || 0;
      }
    }
    const qHasImg = Boolean(q.image_url && String(q.image_url).trim() && String(q.image_url) !== "null");
    const maxBatchLen = qHasImg ? 6 : 15;

    if (curQs.length > 0 && (curLeafCount + addedLeaves > 700 || curQs.length >= maxBatchLen)) {
      subBatches.push({ qs: curQs, unitKeys: Array.from(curUnits) });
      curQs = [];
      curUnits = new Set();
      curLeafCount = 0;
    }
    curQs.push(q);
    for (const uk of uks) {
      if (!curUnits.has(uk)) {
        curUnits.add(uk);
        curLeafCount += taxIndex.macroByKey.get(uk)?.leafCount || 0;
      }
    }
  }
  if (curQs.length > 0) {
    subBatches.push({ qs: curQs, unitKeys: Array.from(curUnits) });
  }

  const resolvedByQid = new Map();

  for (const sb of subBatches) {
    const rawResults = await runStage2LeafClassification(
      sb.qs,
      sb.unitKeys,
      taxIndex,
      contextByQid,
      false
    );
    const rMap = new Map();
    for (const r of rawResults) {
      if (r?.question_id) rMap.set(String(r.question_id).trim(), r);
    }

    const needRetry = [];
    const sampleBookForCheck = String(sb.qs[0]?.book_name || sb.qs[0]?.source_book_name || sb.qs[0]?.pdf_source || "").trim();
    const allowedPrefsForCheck = getAllowedSemesterPrefixesForBook(sampleBookForCheck);

    for (const q of sb.qs) {
      const r = rMap.get(q.question_id);
      const leaf = r ? resolveLeafCode(r.taxonomy_id, taxIndex) : null;
      const prefixOk =
        !allowedPrefsForCheck ||
        (leaf && allowedPrefsForCheck.some((p) => leaf.code.toUpperCase().startsWith(p)));
      if (leaf && prefixOk) {
        resolvedByQid.set(q.question_id, { raw: r, leaf });
      } else {
        needRetry.push(q);
      }
    }

    // 유효하지 않은 코드나 누락이 발생했을 경우 더 넓은 단원 후보로 즉시 정밀 재시도
    if (needRetry.length > 0) {
      const retryStage1 = await runStage1MacroRouting(needRetry, taxIndex, contextByQid);
      const widerUnits = new Set(sb.unitKeys);
      for (const uks of retryStage1.values()) {
        for (const uk of uks) widerUnits.add(uk);
      }
      const retryResults = await runStage2LeafClassification(
        needRetry,
        Array.from(widerUnits).slice(0, 8),
        taxIndex,
        contextByQid,
        true
      );
      const rrMap = new Map();
      for (const r of retryResults) {
        if (r?.question_id) rrMap.set(String(r.question_id).trim(), r);
      }
      for (const q of needRetry) {
        const r = rrMap.get(q.question_id) || rMap.get(q.question_id) || {};
        let leaf = resolveLeafCode(r.taxonomy_id, taxIndex);
        if (!leaf) {
          // 최후 안전장치: 선택된 첫 단원의 첫 리프 코드
          const firstUk = (retryStage1.get(q.question_id) || sb.unitKeys)[0];
          const firstCatUpper = taxIndex.macroByKey.get(firstUk)?.categoryUppers?.[0];
          if (firstCatUpper) leaf = resolveLeafCode(firstCatUpper, taxIndex);
        }
        if (leaf) {
          resolvedByQid.set(q.question_id, { raw: r, leaf, retried: true });
        }
      }
    }
  }

  return resolvedByQid;
}

// ============================================================================
// DB 업데이트 페이로드 생성 (기존 유효 메타데이터 100% 보존)
// ============================================================================
const VALID_DIFFS = new Set(["최하", "하", "중", "상", "최상"]);
const VALID_COGS = new Set(["이해 및 연산", "적용 및 응용", "추론 및 문제 해결"]);
const VALID_PTYPES = new Set(["MULTIPLE_CHOICE", "SUBJECTIVE", "DESCRIPTIVE"]);

function buildDbUpdatePayloads(q, aiEntry, taxIndex) {
  const { raw, leaf } = aiEntry;
  const book = String(q.book_name || q.source_book_name || q.pdf_source || "").trim();

  const qdbPatch = {
    taxonomy_id: leaf.code,
    taxonomy_name: leaf.leafName,
    updated_at: new Date().toISOString(),
  };

  // 서브 분류: 기존 값이 없을 때만 선택적 반영 (메인 코드와 다를 때만)
  const existingSub = String(q.sub_taxonomy_id || "").trim();
  if (!isEMHTaxonomy(existingSub) && raw?.sub_taxonomy_id) {
    const subLeaf = resolveLeafCode(raw.sub_taxonomy_id, taxIndex);
    if (subLeaf && subLeaf.code !== leaf.code) {
      qdbPatch.sub_taxonomy_id = subLeaf.code;
      qdbPatch.sub_taxonomy_name = subLeaf.leafName;
    }
  }

  // 사고력(THK) 분류:
  // 1) 기존 thk_taxonomy_id가 유효하면 그대로 보존
  // 2) 기존 taxonomy_id에 THK-*가 잘못 들어가 있었다면 thk_taxonomy_id로 이관
  // 3) 둘 다 없으면 AI가 판정한 thk_taxonomy_id 반영
  const existingThk = resolveThkCode(q.thk_taxonomy_id, taxIndex);
  const misplacedThk = resolveThkCode(q.taxonomy_id, taxIndex);
  const aiThk = resolveThkCode(raw?.thk_taxonomy_id, taxIndex);

  if (!existingThk) {
    const chosenThk = misplacedThk || aiThk;
    if (chosenThk) {
      qdbPatch.thk_taxonomy_id = chosenThk.category_id;
      qdbPatch.thk_taxonomy_name = chosenThk.fullPath;
    }
  }

  // 난이도 / 인지영역 / 문제유형 / 예상정답률: 기존 유효 값이 있으면 절대 덮어쓰지 않음!
  const curDiff = String(q.difficulty || "").trim();
  if (!VALID_DIFFS.has(curDiff) && VALID_DIFFS.has(raw?.difficulty)) {
    qdbPatch.difficulty = raw.difficulty;
  }

  const curCog = String(q.cognitive_level || "").trim();
  if (!VALID_COGS.has(curCog) && VALID_COGS.has(raw?.cognitive_level)) {
    qdbPatch.cognitive_level = raw.cognitive_level;
  }

  const curPtype = String(q.problem_type || "").trim();
  if (!VALID_PTYPES.has(curPtype) && VALID_PTYPES.has(raw?.problem_type)) {
    qdbPatch.problem_type = raw.problem_type;
  }

  const curProb = Number(q.solving_probability);
  if ((!Number.isFinite(curProb) || curProb <= 0) && Number.isFinite(Number(raw?.solving_probability))) {
    qdbPatch.solving_probability = Math.max(15, Math.min(95, Math.round(Number(raw.solving_probability))));
  }

  // target_grade_code 보강
  const inferredGrade = inferTargetGradeCode(q.target_grade_code, leaf.code, book);
  if (!q.target_grade_code && inferredGrade) {
    qdbPatch.target_grade_code = inferredGrade;
  }

  // textbook_question 동기화 페이로드
  const tqPatch = {
    taxonomy_id: leaf.code,
    taxonomy_name: leaf.leafName,
  };
  if (qdbPatch.sub_taxonomy_id) {
    tqPatch.sub_taxonomy_id = qdbPatch.sub_taxonomy_id;
    tqPatch.sub_taxonomy_name = qdbPatch.sub_taxonomy_name;
  }
  if (qdbPatch.thk_taxonomy_id) {
    tqPatch.thk_taxonomy_id = qdbPatch.thk_taxonomy_id;
    tqPatch.thk_taxonomy_name = qdbPatch.thk_taxonomy_name;
  }
  if (qdbPatch.difficulty) tqPatch.difficulty = qdbPatch.difficulty;
  if (qdbPatch.problem_type) tqPatch.problem_type = qdbPatch.problem_type;

  return { qdbPatch, tqPatch };
}

async function applySingleUpdateToSupabase(questionId, qdbPatch, tqPatch) {
  let { error: qErr } = await supabase
    .from("question_db")
    .update(qdbPatch)
    .eq("question_id", questionId);

  if (qErr && qErr.code === "42703") {
    const fallbackPatch = { ...qdbPatch };
    delete fallbackPatch.target_grade_code;
    const retry = await supabase
      .from("question_db")
      .update(fallbackPatch)
      .eq("question_id", questionId);
    qErr = retry.error;
  }
  if (qErr) {
    throw new Error(`question_db 업데이트 실패 (${questionId}): ${qErr.message}`);
  }

  // textbook_question 동기화 (해당 question_id가 있는 행 전체)
  const { error: tqErr } = await supabase
    .from("textbook_question")
    .update(tqPatch)
    .eq("question_id", questionId);

  if (tqErr) {
    await supabase
      .from("textbook_question")
      .update({ taxonomy_id: tqPatch.taxonomy_id })
      .eq("question_id", questionId);
  }
}

// ============================================================================
// 메인 실행 파이프라인
// ============================================================================
async function main() {
  const tStart = Date.now();
  console.log(`🚀 [LOGICA Taxonomy Auto-Assigner] 모드: ${IS_APPLY ? "실제 DB 반영(--apply)" : `Dry-Run 파일럿(--pilot ${PILOT_COUNT || 25})`} | 모델: ${PRIMARY_MODEL}`);

  // Fast network preflight check
  await fetch(`${SUPABASE_URL}/rest/v1/`, {
    method: "HEAD",
    headers: { apikey: SUPABASE_SERVICE_KEY },
    signal: AbortSignal.timeout(3000),
  });

  // 1. 로컬 캐시 스냅샷이 있으면 마스터 분류는 빠르게 읽거나 DB에서 최신 조회
  console.log("📥 1/4. Supabase 마스터 분류 체계 및 question_db 전체 스캔 중...");
  const [rawCats, rawItems, rawThks, allQuestions] = await Promise.all([
    fetchAllOrdered(
      "master_category",
      "category_id, curriculum_version, depth1, depth2, depth3, depth4, depth5, depth6, depth7, full_path, is_outdated",
      "category_id"
    ),
    fetchAllOrdered("master_item", "item_id, category_id, depth8, depth6, type", "item_id"),
    fetchAllOrdered(
      "thinking_category",
      "category_id, depth1, depth2, depth3, full_path, sort_order, is_active",
      "category_id"
    ).catch(() => []),
    fetchQuestionDbShards(
      "question_id, item_id, parent_question_id, derivation_type, is_hidden, taxonomy_id, taxonomy_name, sub_taxonomy_id, sub_taxonomy_name, thk_taxonomy_id, thk_taxonomy_name, difficulty, cognitive_level, problem_type, solving_probability, book_name, source_book_name, pdf_source, raw_source_tags, final_printed_page, detected_page_num, question_number, sub_num, sub_sub_num, question, question_2, options, answer, image_url, image_2_url, visual_desc, step_1_concept, step_2_approach, step_3_process, explanation, solution, target_grade_code"
    ),
  ]);

  const taxIndex = buildTaxonomyIndex(rawCats, rawItems, rawThks);
  console.log(
    `✅ 마스터 분류 로드 완료: 카테고리 ${taxIndex.catByUpper.size}개 | 리프 코드(초1·2 Depth6 + 초3+ Depth8) ${taxIndex.assignableLeafByUpper.size}개 | 중단원(MacroUnits) ${taxIndex.macroUnits.length}개 | 사고력(THK) ${taxIndex.thkByUpper.size}개`
  );

  const qById = new Map(allQuestions.map((q) => [q.question_id, q]));

  // 미분류 타겟 필터링 (활성 문항 중 taxonomy_id가 E/M/H로 시작하지 않는 문항)
  let targets = allQuestions.filter((q) => {
    const isHidden = q.is_hidden === true || q.is_hidden === "Y" || q.is_hidden === "true";
    if (isHidden) return false;
    if (!INCLUDE_CONFIDENTIAL && isConfidentialQuestionObj(q)) return false;
    return !isEMHTaxonomy(q.taxonomy_id);
  });

  console.log(`🎯 감지된 미배정 타겟 문항 수: ${targets.length}건`);
  if (targets.length === 0) {
    console.log("✨ 배정할 미분류 문항이 없습니다. 종료합니다.");
    return;
  }

  // 실행 전 원본 백업 저장 (최초 1회 보존)
  const backupPath = path.join(WORK_DIR, "pre_assign_backup.json");
  if (!fs.existsSync(backupPath)) {
    fs.writeFileSync(backupPath, JSON.stringify(targets, null, 2), "utf8");
    console.log(`💾 원본 백업 저장 완료: ${backupPath}`);
  }

  // 주변 문맥 인덱스 생성
  const contextByQid = buildContextMapForTargets(targets, allQuestions);
  console.log(`🧭 문맥 보강(동일 페이지/직전 문항/참조 쪽수) 적용 대상: ${contextByQid.size}건`);

  // 체크포인트 로드 (--apply 모드일 때 이미 완료된 문항 스킵)
  const checkpointPath = path.join(WORK_DIR, "assigned_checkpoint.jsonl");
  const completedIds = new Set();
  if (IS_APPLY && fs.existsSync(checkpointPath)) {
    const lines = fs.readFileSync(checkpointPath, "utf8").split(/\r?\n/).filter(Boolean);
    for (const ln of lines) {
      try {
        const obj = JSON.parse(ln);
        if (obj?.question_id && obj?.applied) completedIds.add(obj.question_id);
      } catch {}
    }
    if (completedIds.size > 0) {
      const before = targets.length;
      targets = targets.filter((q) => !completedIds.has(q.question_id));
      console.log(`♻️ 체크포인트 복원: 기완료 ${completedIds.size}건 제외 -> 남은 대상 ${targets.length}/${before}건`);
    }
  }

  // 파일럿 모드면 다양한 학년/유형(초1·2 A1/A2, B1/B2, C1/C2, 초등경시 5-1, 이미지 문항, 성찰 문항, THK 오기입 문항)을 골고루 표본 추출!
  if (!IS_APPLY) {
    const n = PILOT_COUNT || 24;
    const picked = [];
    const pickWhere = (pred, maxK) => {
      for (const q of targets) {
        if (picked.length >= n) break;
        if (picked.some((p) => p.question_id === q.question_id)) continue;
        if (pred(q)) {
          picked.push(q);
          if (--maxK <= 0) break;
        }
      }
    };
    pickWhere((q) => /pull up A1/i.test(q.book_name || q.source_book_name || "") && parsePageNum(q) < 130, 4);
    pickWhere((q) => /pull up A2/i.test(q.book_name || q.source_book_name || "") && parsePageNum(q) < 130, 3);
    pickWhere((q) => /초등로지카.*2-1/i.test(q.book_name || q.source_book_name || ""), 3);
    pickWhere((q) => /pull up B[12]/i.test(q.book_name || q.source_book_name || "") && parsePageNum(q) < 120, 3);
    pickWhere((q) => /pull up C[12]/i.test(q.book_name || q.source_book_name || "") && parsePageNum(q) < 120, 3);
    pickWhere((q) => /초등경시 5-1/i.test(q.pdf_source || ""), 2);
    pickWhere((q) => Boolean(q.image_url) && String(q.question || "").length < 25, 3);
    pickWhere((q) => /순환소수/.test(String(q.question || "")), 1);
    pickWhere((q) => /(인상적인 내용|고른 이유는 무엇)/.test(String(q.question || "")), 1);
    pickWhere((q) => String(q.taxonomy_id || "").startsWith("THK-"), 1);
    pickWhere((q) => /pull up/i.test(q.book_name || "") && parsePageNum(q) >= 134, 2);
    pickWhere(() => true, n);
    targets = picked.slice(0, n);
    console.log(`🧪 파일럿 표본 ${targets.length}건 추출 완료 (초저학년 Depth 6·도형 비전·선행·성찰·권말 포함)`);
  } else if (LIMIT_COUNT > 0) {
    targets = targets.slice(0, LIMIT_COUNT);
    console.log(`🔢 --limit 적용: ${targets.length}건만 실행합니다.`);
  }

  // 2. 부모 문항 상속(쌍둥이/파생) 무비용 즉시 처리 분리
  const inheritedResults = [];
  const aiTargets = [];

  for (const q of targets) {
    if (q.parent_question_id) {
      const parent = qById.get(String(q.parent_question_id).trim());
      if (parent && isEMHTaxonomy(parent.taxonomy_id)) {
        const leaf = resolveLeafCode(parent.taxonomy_id, taxIndex);
        if (leaf) {
          inheritedResults.push({
            q,
            entry: {
              raw: {
                taxonomy_id: leaf.code,
                sub_taxonomy_id: parent.sub_taxonomy_id || "",
                thk_taxonomy_id: parent.thk_taxonomy_id || "",
                difficulty: parent.difficulty || "중",
                cognitive_level: parent.cognitive_level || "적용 및 응용",
                problem_type: parent.problem_type || "SUBJECTIVE",
                solving_probability: parent.solving_probability || 50,
                confidence: 1.0,
              },
              leaf,
              inheritedFromParent: true,
            },
          });
          continue;
        }
      }
    }
    aiTargets.push(q);
  }

  if (inheritedResults.length > 0) {
    console.log(`👯 부모 문항 분류 자동 상속: ${inheritedResults.length}건`);
  }

  // 3. 교재별 그룹핑 및 페이지순 정렬 후 배치 구성
  const groupedByBook = new Map();
  for (const q of aiTargets) {
    const b = String(q.book_name || q.source_book_name || q.pdf_source || "(기타)").trim();
    if (!groupedByBook.has(b)) groupedByBook.set(b, []);
    groupedByBook.get(b).push(q);
  }

  const allBatches = [];
  for (const [book, list] of groupedByBook.entries()) {
    const sorted = sortBookQuestions(list);
    // 이미지가 포함된 문항은 6개 단위, 텍스트 전용 문항은 15개 단위로 묶어 응답 품질·속도 최적화
    let cur = [];
    let curImgs = 0;
    for (const q of sorted) {
      const hasImg = Boolean(q.image_url && String(q.image_url).trim() && String(q.image_url) !== "null");
      if (cur.length > 0 && (cur.length >= 15 || (curImgs > 0 && cur.length >= 6) || (hasImg && cur.length >= 6))) {
        allBatches.push({ book, items: cur });
        cur = [];
        curImgs = 0;
      }
      cur.push(q);
      if (hasImg) curImgs++;
    }
    if (cur.length > 0) allBatches.push({ book, items: cur });
  }

  console.log(`⚡ 총 ${aiTargets.length}문항 -> ${allBatches.length}개 배치 생성 (동시성: ${CONCURRENCY})`);

  // 부모 상속분 먼저 DB 반영 (IS_APPLY 시)
  let totalProcessed = 0;
  let totalApplied = 0;
  let totalDepth6Assigned = 0;
  let totalDepth8Assigned = 0;
  let totalFailed = 0;
  const pilotReportRows = [];

  const handleResolvedItem = async (q, aiEntry) => {
    const { qdbPatch, tqPatch } = buildDbUpdatePayloads(q, aiEntry, taxIndex);
    if (aiEntry.leaf.isDepth6Leaf) totalDepth6Assigned++;
    else totalDepth8Assigned++;

    if (IS_APPLY) {
      await applySingleUpdateToSupabase(q.question_id, qdbPatch, tqPatch);
      totalApplied++;
      fs.appendFileSync(
        checkpointPath,
        JSON.stringify({
          question_id: q.question_id,
          taxonomy_id: qdbPatch.taxonomy_id,
          taxonomy_name: qdbPatch.taxonomy_name,
          thk_taxonomy_id: qdbPatch.thk_taxonomy_id || q.thk_taxonomy_id || null,
          confidence: aiEntry.raw?.confidence ?? null,
          applied: true,
          ts: new Date().toISOString(),
        }) + "\n",
        "utf8"
      );
    } else {
      pilotReportRows.push({
        question_id: q.question_id,
        book: q.book_name || q.source_book_name || q.pdf_source,
        page: parsePageNum(q),
        q_num: `${q.question_number || ""}${q.sub_num ? `-${q.sub_num}` : ""}`,
        has_image: Boolean(q.image_url),
        old_tax: q.taxonomy_id,
        new_tax: qdbPatch.taxonomy_id,
        is_depth6: aiEntry.leaf.isDepth6Leaf,
        full_path: aiEntry.leaf.fullPath,
        thk_tax: qdbPatch.thk_taxonomy_id || q.thk_taxonomy_id || null,
        confidence: aiEntry.raw?.confidence ?? null,
        question_preview: truncate(q.question, 110),
      });
    }
  };

  for (const inh of inheritedResults) {
    await handleResolvedItem(inh.q, inh.entry);
    totalProcessed++;
  }

  // 4. 병렬 워커 풀 실행
  let batchCursor = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, allBatches.length) }, async (_, wId) => {
    while (true) {
      const myIdx = batchCursor++;
      if (myIdx >= allBatches.length) break;
      const batchObj = allBatches[myIdx];
      const bStart = Date.now();

      try {
        const resolvedMap = await classifyQuestionBatch(batchObj.items, taxIndex, contextByQid);

        // DB 업데이트는 배치 내 병렬 처리
        await Promise.all(
          batchObj.items.map(async (q) => {
            const aiEntry = resolvedMap.get(q.question_id);
            if (!aiEntry) {
              totalFailed++;
              console.warn(`  ⚠️ [배치 ${myIdx + 1}] 문항 결과 누락: ${q.question_id}`);
              return;
            }
            await handleResolvedItem(q, aiEntry);
            totalProcessed++;
          })
        );

        const elapsedSec = ((Date.now() - bStart) / 1000).toFixed(1);
        const totalElapsedMin = ((Date.now() - tStart) / 60000).toFixed(1);
        if ((myIdx + 1) % 5 === 0 || myIdx + 1 === allBatches.length || !IS_APPLY) {
          console.log(
            `  ✅ [${myIdx + 1}/${allBatches.length}] "${truncate(batchObj.book, 28)}" (${batchObj.items.length}건, ${elapsedSec}s) | 누적 ${totalProcessed}/${targets.length} (Depth6: ${totalDepth6Assigned}, Depth8: ${totalDepth8Assigned}, 실패: ${totalFailed}) | 경과 ${totalElapsedMin}분`
          );
        }
      } catch (err) {
        totalFailed += batchObj.items.length;
        console.error(`  ❌ [배치 ${myIdx + 1}/${allBatches.length}] "${batchObj.book}" 실패:`, err.message || err);
      }
    }
  });

  await Promise.all(workers);

  const totalSec = ((Date.now() - tStart) / 1000).toFixed(1);
  console.log("\n=================================================================");
  console.log(`🎉 실행 완료! (총 소요: ${totalSec}초)`);
  console.log(`- 처리 완료: ${totalProcessed}/${targets.length}건 (DB 반영: ${totalApplied}건, 실패: ${totalFailed}건)`);
  console.log(`- 초등 1·2학년 Depth 6 배정: ${totalDepth6Assigned}건 | 초3~중3 Depth 8 배정: ${totalDepth8Assigned}건`);
  console.log(
    `- Gemini API 호출: ${tokenStats.calls}회 | 입력 토큰: ${tokenStats.promptTokens.toLocaleString()} | 출력+사고 토큰: ${(tokenStats.outputTokens + tokenStats.thoughtTokens).toLocaleString()}`
  );
  console.log("=================================================================");

  if (!IS_APPLY && pilotReportRows.length > 0) {
    const pilotOutPath = path.join(WORK_DIR, "pilot_results.json");
    fs.writeFileSync(pilotOutPath, JSON.stringify(pilotReportRows, null, 2), "utf8");
    console.log(`\n📋 파일럿 분류 결과 샘플 (${pilotReportRows.length}건):`);
    for (const r of pilotReportRows) {
      console.log(
        `  • [${r.is_depth6 ? "Depth6" : "Depth8"} | ${r.new_tax}${r.thk_tax ? ` + ${r.thk_tax}` : ""}] (${r.book} p.${r.page} #${r.q_num}${r.has_image ? " 🖼️" : ""})\n` +
        `    경로: ${r.full_path}\n` +
        `    문항: ${r.question_preview}`
      );
    }
  }
}

main().catch((err) => {
  console.error("FATAL ERROR:", err);
  process.exit(1);
});
