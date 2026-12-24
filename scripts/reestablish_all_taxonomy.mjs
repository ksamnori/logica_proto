#!/usr/bin/env node
/**
 * scripts/reestablish_all_taxonomy.mjs
 *
 * [LOGICA taxonomy_id · item_id 전수 재정립 파이프라인 v2 — 1차(경량 모델) + 2차(검증 모델) 구조]
 *
 * 흐름:
 *   1) backup : 원본 분류 스냅샷 저장
 *   2) scan   : 1차 경량 모델(gemini-3.5-flash-lite)로 전체 문항 독립 판정
 *               - 기존 코드와 같으면 확정(UNCHANGED), 다르면 2차 검증 대기(NEEDS_VERIFY)
 *               - 끝나면 같은 범위의 검증 대기 문항을 자동으로 2차 검증 (--no-verify 로 끌 수 있음)
 *   3) verify : 2차 검증 모델(gemini-3.8-flash)이 [기존 코드 A] vs [1차 판정 B]를 함께 보고 최종 결정
 *               - A, B 모두 틀렸으면 목록 안의 다른 코드를 고르거나, 단원 자체가 틀렸으면 처음부터 다시 분류
 *               - 교재 학년 범위를 벗어나거나 학년이 바뀌는 결정은 자동 반영하지 않고 검수 목록(REVIEW_FLAGGED)으로 분리
 *   4) status : 진행 현황
 *   5) apply  : 최종 결정 중 AUTO_APPLY만 question_db + textbook_question 에 반영
 *   rollback  : 백업 시점으로 복구
 *
 * 실행 (c:\logica\logica_admin 에서):
 *   node scripts/reestablish_all_taxonomy.mjs --stage backup
 *   node scripts/reestablish_all_taxonomy.mjs --stage scan --grade E1,E2
 *   node scripts/reestablish_all_taxonomy.mjs --stage scan --grade E3,E4
 *   node scripts/reestablish_all_taxonomy.mjs --stage scan --grade E5,E6
 *   node scripts/reestablish_all_taxonomy.mjs --stage scan --grade M1,M2,M3,H1,H2,H3,OTHER
 *   node scripts/reestablish_all_taxonomy.mjs --stage verify            (검증 대기분만 따로 처리)
 *   node scripts/reestablish_all_taxonomy.mjs --stage status
 *   node scripts/reestablish_all_taxonomy.mjs --stage apply
 *   node scripts/reestablish_all_taxonomy.mjs --stage rollback
 *
 * 옵션:
 *   --grade E1,E2            학년 범위 (기본 ALL)
 *   --book "초등로지카 PRO 2" 교재명 포함 필터
 *   --limit 200              이번 실행 처리 건수 제한
 *   --concurrency 6          병렬 작업 수 (scan 기본 8, verify 기본 6, apply/rollback 기본 6 — DB 커넥션 보호)
 *   --model <id>             1차 스캔 모델 (기본 gemini-3.5-flash-lite)
 *   --verify-model <id>      2차 검증 모델 (기본 gemini-3.8-flash)
 *   --with-thk               사고력(THK) 분류가 빈 문항에 사고력 분류도 채움 (기본 끔: 토큰 절약)
 *   --media-res MEDIUM       이미지 해상도 LOW | MEDIUM | HIGH (기본 MEDIUM)
 *   --no-verify              scan 후 자동 2차 검증을 하지 않음
 *   --rescan-unresolved      1차에서 코드를 못 정한 문항(2차 검증 전)을 1차 모델로 다시 판정
 *   --direct                 verify 시 1차 판정이 없는 문항도 검증 모델이 기존 코드만 보고 바로 판정 (1차 생략)
 *   --only-agreed            apply 시 [1차·2차 일치] 또는 [기존 유지 + item_id 동기화]만 반영
 *   --include-flagged        apply 시 검수 분리(REVIEW_FLAGGED) 항목도 2차 결정대로 반영
 *   --include-confidential   대외비(입학테스트·진단평가) 문항 포함
 *   --backup-file <경로>      rollback 대상 백업 파일 (기본 latest_backup.json)
 *   --all                    rollback 시 반영 기록과 무관하게 백업 전체 복구
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

// ============================================================================
// .env.local 직접 파싱 (Windows OS 환경변수의 한글 자리표시자보다 .env.local 실제 키를 우선)
// ============================================================================
function isCleanAsciiSecret(v) {
  return Boolean(v && v.length >= 10 && /^[\x21-\x7E]+$/.test(v));
}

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
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1).trim();
    } else {
      const hashIdx = val.indexOf(" #");
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
    }
    if (key && val) map[key] = val;
  }
  return map;
}

const dotEnvMap = parseEnvFile(path.join(ROOT_DIR, ".env.local"));
const siblingBoardEnvMap = parseEnvFile(path.resolve(ROOT_DIR, "../logica_board/.env.local"));

function pickCleanEnv(...candidates) {
  for (const c of candidates) {
    const s = String(c || "")
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/^["'`]+|["'`]+$/g, "")
      .trim();
    if (isCleanAsciiSecret(s)) return s;
  }
  return "";
}

// ============================================================================
// CLI
// ============================================================================
const args = process.argv.slice(2);
const hasFlag = (f) => args.includes(f);
const getArgVal = (f, def = null) => {
  const idx = args.indexOf(f);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : def;
};

const STAGE = String(getArgVal("--stage", "") || "").trim().toLowerCase();
const GRADE_FILTER_RAW = String(getArgVal("--grade", "ALL") || "ALL").trim().toUpperCase();
const BOOK_FILTER = String(getArgVal("--book", "") || "").trim();
const LIMIT_COUNT = getArgVal("--limit") ? parseInt(getArgVal("--limit"), 10) : 0;
const INCLUDE_CONFIDENTIAL = hasFlag("--include-confidential");
const INCLUDE_FLAGGED = hasFlag("--include-flagged");
const ONLY_AGREED = hasFlag("--only-agreed");
const NO_AUTO_VERIFY = hasFlag("--no-verify");
const RESCAN_UNRESOLVED = hasFlag("--rescan-unresolved");
const DIRECT_VERIFY = hasFlag("--direct");
const SKIP_MAIN_WB = hasFlag("--skip-main-wb");
const REAPPLY_ALL = hasFlag("--reapply-all");
const CONCURRENCY_ARG = getArgVal("--concurrency") ? parseInt(getArgVal("--concurrency"), 10) : 0;
const SCAN_CONCURRENCY = CONCURRENCY_ARG || 8;
const VERIFY_CONCURRENCY = CONCURRENCY_ARG || 6;
const APPLY_CONCURRENCY = CONCURRENCY_ARG || 6;
const SHARD_FETCH_CONCURRENCY = 3;
const SCAN_MODEL = getArgVal("--model", "gemini-3.5-flash-lite");
const VERIFY_MODEL = getArgVal("--verify-model", "gemini-3.8-flash");
/** 사고력(THK) 분류도 함께 채울지 (기본 끔 — 사고력 분류표가 호출마다 들어가 토큰이 크게 늘어남) */
const WITH_THK = hasFlag("--with-thk");
/** 이미지 해상도 (LOW | MEDIUM | HIGH). Gemini 3 계열 기본값은 HIGH(이미지당 최대 약 1,100토큰) */
const MEDIA_RES = String(getArgVal("--media-res", "MEDIUM") || "MEDIUM").trim().toUpperCase();

/** 교재 학기 범위의 말단 코드 수가 이 값 이하이면 1단계(단원 고르기)를 건너뛰고 바로 말단 코드를 고름 */
const DIRECT_LEAF_LIMIT = 150;
/** 한 번의 말단 분류 호출에 넣는 후보 코드 수 상한 (한글 설명 1줄이 약 30~45토큰이라 너무 크면 비용이 급증) */
const MAX_LEAVES_PER_CALL = 350;

const WORK_DIR = getArgVal("--workdir", path.join(ROOT_DIR, ".taxonomy_reestablish"));
const BACKUP_DIR = path.join(WORK_DIR, "backups");
const LATEST_BACKUP_PATH = path.join(BACKUP_DIR, "latest_backup.json");
const SCAN_JSONL_PATH = path.join(WORK_DIR, "scan_decisions.jsonl");
const VERIFY_JSONL_PATH = path.join(WORK_DIR, "verify_decisions.jsonl");
const APPLIED_JSONL_PATH = path.join(WORK_DIR, "applied_checkpoint.jsonl");
const SUMMARY_JSON_PATH = path.join(WORK_DIR, "scan_summary.json");
const FLAGGED_JSON_PATH = path.join(WORK_DIR, "review_flagged.json");

const VALID_STAGES = ["backup", "scan", "verify", "status", "apply", "rollback"];
if (!VALID_STAGES.includes(STAGE)) {
  console.log(`
사용법: node scripts/reestablish_all_taxonomy.mjs --stage <${VALID_STAGES.join("|")}> [옵션]

  1. 백업     : --stage backup
  2. 스캔     : --stage scan --grade E1,E2   (1차 경량 모델 판정 → 끝나면 2차 검증 자동 실행)
                --stage scan --grade E3,E4
                --stage scan --grade E5,E6
                --stage scan --grade M1,M2,M3,H1,H2,H3,OTHER
  3. 검증     : --stage verify               (검증 대기분만 따로 처리할 때)
  4. 현황     : --stage status
  5. DB 반영  : --stage apply                (--only-agreed / --include-flagged 선택)
  롤백        : --stage rollback
`);
  process.exit(STAGE ? 1 : 0);
}

const SUPABASE_URL = pickCleanEnv(
  dotEnvMap.NEXT_PUBLIC_SUPABASE_URL,
  siblingBoardEnvMap.LOGICA_QDB_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_URL
);
const SUPABASE_SERVICE_KEY = pickCleanEnv(
  dotEnvMap.SUPABASE_SERVICE_ROLE_KEY,
  siblingBoardEnvMap.LOGICA_QDB_SUPABASE_SERVICE_ROLE_KEY,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);
const GEMINI_API_KEY = pickCleanEnv(
  dotEnvMap.GEMINI_API_KEY,
  dotEnvMap.HQ_GEMINI_API_KEY,
  siblingBoardEnvMap.GEMINI_API_KEY,
  process.env.GEMINI_API_KEY,
  process.env.HQ_GEMINI_API_KEY
);

if (STAGE !== "status" && (!SUPABASE_URL || !SUPABASE_SERVICE_KEY)) {
  console.error("❌ .env.local 에 NEXT_PUBLIC_SUPABASE_URL 또는 SUPABASE_SERVICE_ROLE_KEY가 없습니다.");
  process.exit(1);
}
if ((STAGE === "scan" || STAGE === "verify") && !GEMINI_API_KEY) {
  console.error("❌ .env.local 에 GEMINI_API_KEY가 없습니다.");
  process.exit(1);
}

fs.mkdirSync(BACKUP_DIR, { recursive: true });

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const supabase =
  SUPABASE_URL && SUPABASE_SERVICE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false },
      })
    : null;

// ============================================================================
// normalize.ts 동일 규칙 (매쓰플랫 단원 헤더 밀림 및 BOGUS 카테고리 제거)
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
// 공통 유틸리티 & 학년 판별
// ============================================================================
const CONFIDENTIAL_EXAM_REGEX = /(?:입학\s*테스트|진단\s*평가)/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

function isHiddenRow(q) {
  return Boolean(q && (q.is_hidden === true || q.is_hidden === "Y" || q.is_hidden === "true"));
}

function asObject(v) {
  if (!v) return {};
  if (typeof v === "string") {
    const t = v.trim();
    if (t.startsWith("{") && t.endsWith("}")) {
      try {
        const parsed = JSON.parse(t);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
      } catch {
        return {};
      }
    }
    return {};
  }
  return typeof v === "object" && !Array.isArray(v) ? v : {};
}

function truncate(s, maxLen = 280) {
  if (!s) return "";
  const t = String(s).replace(/\s+/g, " ").trim();
  return t.length > maxLen ? t.slice(0, maxLen) + "…" : t;
}

function sanitizeCode(val) {
  if (!val) return "";
  const s = String(val).trim();
  const up = s.toUpperCase();
  if (!up || ["NONE", "NULL", "UNDEFINED", "미분류", "N/A", "-"].includes(up)) return "";
  const m = s.match(/[EMH]\d{2,3}(?:-[0-9A-Za-z_]+)+/i);
  if (m) return m[0].toUpperCase();
  return s.split(/[\s:()\[\]]+/)[0].trim().toUpperCase();
}

function extractGradeCodeFromCode(code) {
  const m = String(code || "").trim().toUpperCase().match(/^([EMH][1-6])/);
  return m ? m[1] : "";
}

function bookNameOf(q) {
  return String(q?.book_name || q?.source_book_name || q?.pdf_source || "").trim();
}

function inferQuestionGradeBucket(q) {
  const book = `${q.book_name || ""} ${q.source_book_name || ""} ${q.pdf_source || ""}`.trim();

  if (/pull\s*up\s*A[12]/i.test(book)) return "E2";
  if (/pull\s*up\s*B[12]/i.test(book)) return "E3";
  if (/pull\s*up\s*C[12]/i.test(book)) return "E4";

  const mMid = book.match(/(?:중등?\s*([1-3])|중([1-3])|\b([789])-[1-4]\b|M([1-3]))/i);
  if (mMid) {
    const n = mMid[1] || mMid[2] || (mMid[3] ? String(Number(mMid[3]) - 6) : "") || mMid[4];
    if (n) return `M${n}`;
  }
  const mHigh = book.match(/(?:고등?\s*([1-3])|고([1-3])|H([1-3]))/i);
  if (mHigh) {
    const n = mHigh[1] || mHigh[2] || mHigh[3];
    if (n) return `H${n}`;
  }
  for (let g = 1; g <= 6; g++) {
    const re = new RegExp(`(초등?\\s*${g}|초${g}|${g}학년|\\b${g}-[1-4]\\b|E${g})`, "i");
    if (re.test(book) && !book.includes("중") && !book.includes("고")) return `E${g}`;
  }

  const exp = String(q.target_grade_code || "").trim().toUpperCase().split("-")[0];
  if (/^[EMH][1-6]$/.test(exp)) return exp;

  const fromTax = extractGradeCodeFromCode(q.taxonomy_id) || extractGradeCodeFromCode(q.item_id);
  if (fromTax) return fromTax;

  return "OTHER";
}

function getAllowedSemesterPrefixesForBook(bookName) {
  const b = String(bookName || "").trim();
  if (/pull\s*up\s*A[12]/i.test(b)) return ["E11", "E12", "E21", "E22"];
  if (/pull\s*up\s*B[12]/i.test(b)) return ["E21", "E22", "E31", "E32"];
  if (/pull\s*up\s*C[12]/i.test(b)) return ["E31", "E32", "E41", "E42"];

  const mSem = b.match(/([1-6])학년\s*([1-2])학기/);
  if (mSem && !b.includes("중")) {
    const g = mSem[1];
    return [`E${g}1`, `E${g}2`];
  }

  const mLogica = b.match(/초등\s*로지카\s*(?:MAX|PRO|CORE)?\s*([1-6])-[1-4]/i);
  if (mLogica) {
    const g = mLogica[1];
    return [`E${g}1`, `E${g}2`];
  }

  const gBucket = inferQuestionGradeBucket({ book_name: b });
  if (/^[EMH][1-6]$/.test(gBucket)) {
    return [`${gBucket}1`, `${gBucket}2`];
  }
  return null;
}

/** 로지카 교재의 「학년-권」에서 주 학기를 추정 (1·2권 → 1학기, 3·4권 → 2학기) */
function inferPrimarySemesterPrefix(bookName) {
  const b = String(bookName || "").trim();
  const mLogica = b.match(/초등\s*로지카\s*(?:MAX|PRO|CORE)?\s*([1-6])-([1-4])/i);
  if (mLogica) {
    const q = parseInt(mLogica[2], 10);
    return `E${mLogica[1]}${q <= 2 ? "1" : "2"}`;
  }
  const mSem = b.match(/([1-6])학년\s*([1-2])학기/);
  if (mSem && !b.includes("중")) return `E${mSem[1]}${mSem[2]}`;
  return null;
}

function inferSoftBookGradeHint(bookName) {
  const b = String(bookName || "").trim();
  if (/pull\s*up\s*A1/i.test(b)) return "초등 1~2학년 사고력 수학 (초1·초2 Depth 6 범위 내 매핑)";
  if (/pull\s*up\s*A2/i.test(b)) return "초등 1~2학년 사고력 수학 (초1-2~초2-2 Depth 6 범위 중심 매핑)";
  if (/pull\s*up\s*B[12]/i.test(b)) return "초등 3학년(일부 초2) 사고력 수학 (E31~E32 및 E21~E22 범위)";
  if (/pull\s*up\s*C[12]/i.test(b)) return "초등 4학년(일부 초3) 사고력 수학 (E41~E42 및 E31~E32 범위)";

  const primary = inferPrimarySemesterPrefix(b);
  const mLogica = b.match(/초등\s*로지카\s*(?:MAX|PRO|CORE)?\s*([1-6])-([1-4])/i);
  if (mLogica && primary) {
    return `초등로지카 ${mLogica[1]}학년 ${mLogica[1]}-${mLogica[2]}권 (주 학기 ${primary}. 다른 학기 코드는 문항이 명백히 그 학기 내용일 때만 선택)`;
  }

  const gBucket = inferQuestionGradeBucket({ book_name: b });
  if (gBucket !== "OTHER") return `대상 학년 코드: ${gBucket}`;
  return "문항 본문·이미지·풀이 개념에 가장 정확히 부합하는 학년·단원 선택";
}

function isCodeAllowedForBook(code, bookName) {
  const allowed = getAllowedSemesterPrefixesForBook(bookName);
  if (!allowed) return null; // 판단 불가
  const up = String(code || "").toUpperCase();
  return allowed.some((p) => up.startsWith(p));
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
  if (validUrl && validUrl !== "null" && !lower.startsWith("http") && !lower.startsWith("data:image")) {
    const cleanPath = validUrl
      .replace(/^\/+/, "")
      .replace(/^(?:system_images\/questions\/|question_images\/|questions\/)/, "");
    validUrl = `${SUPABASE_URL}/storage/v1/object/public/question_images/${cleanPath}`;
  }
  return validUrl;
}

// ============================================================================
// Supabase 8-샤드 로더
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

async function detectQuestionDbColumns() {
  const { data, error } = await supabase.from("question_db").select("*").limit(1);
  if (error) throw new Error(`question_db 스키마 확인 실패: ${error.message}`);
  const row = data?.[0];
  return new Set(row && typeof row === "object" ? Object.keys(row) : []);
}

async function fetchQuestionDbShards(desiredCols, existingColSet, maxConcurrency = SHARD_FETCH_CONCURRENCY) {
  const selectCols =
    existingColSet && existingColSet.size > 0
      ? desiredCols.filter((c) => existingColSet.has(c)).join(", ")
      : desiredCols.join(", ");

  const step = 1000;
  // 동시 8샤드 풀스캔으로 인한 Postgres max_connections 포화(53300) 방지를 위해 최대 3워커 풀로 제한
  const shardResults = new Array(UUID_SHARDS.length).fill(null).map(() => []);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(maxConcurrency, UUID_SHARDS.length));

  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIdx < UUID_SHARDS.length) {
      const idx = nextIdx++;
      const [lo, hi] = UUID_SHARDS[idx];
      const rows = [];
      let cursor = null;
      while (true) {
        let lastErr = null;
        let pageData = null;
        for (let attempt = 1; attempt <= 4; attempt++) {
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
          await sleep(300 * attempt);
        }
        if (lastErr || !pageData) {
          throw new Error(`question_db 샤드 조회 실패: ${lastErr?.message || "unknown"}`);
        }
        if (pageData.length === 0) break;
        rows.push(...pageData);
        if (pageData.length < step) break;
        cursor = String(pageData[pageData.length - 1].question_id);
      }
      shardResults[idx] = rows;
    }
  });

  await Promise.all(workers);
  return shardResults.flat();
}

const SCAN_QUESTION_COLS = [
  "question_id",
  "item_id",
  "parent_question_id",
  "is_hidden",
  "taxonomy_id",
  "taxonomy_name",
  "sub_taxonomy_id",
  "sub_taxonomy_name",
  "thk_taxonomy_id",
  "thk_taxonomy_name",
  "book_name",
  "source_book_name",
  "pdf_source",
  "raw_source_tags",
  "final_printed_page",
  "detected_page_num",
  "question_number",
  "sub_num",
  "sub_sub_num",
  "question",
  "question_2",
  "options",
  "answer",
  "image_url",
  "image_2_url",
  "visual_desc",
  "step_1_concept",
  "step_2_approach",
  "step_3_process",
  "explanation",
  "solution",
  "target_grade_code",
];

// ============================================================================
// 마스터 분류 인덱스 (DB 정본 직접 병렬 로드)
// ============================================================================
async function loadMasterTaxonomyData() {
  const [rawCats, rawItems, rawThks] = await Promise.all([
    fetchAllOrdered(
      "master_category",
      "category_id, curriculum_version, depth1, depth2, depth3, depth4, depth5, depth6, depth7, full_path",
      "category_id"
    ),
    fetchAllOrdered("master_item", "item_id, category_id, depth8, depth6, type", "item_id"),
    fetchAllOrdered(
      "thinking_category",
      "category_id, depth1, depth2, depth3, full_path, sort_order, is_active",
      "category_id"
    ).catch(() => []),
  ]);

  return { rawCats, rawItems, rawThks };
}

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
    if (!catByUpper.has(cUpper)) continue;
    if (itemByUpper.has(iUpper)) continue;

    // 초1·초2는 depth8이 null이고 depth6에 말단 세부유형명이 들어 있음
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

  const assignableLeafByUpper = new Map();
  for (const [cUpper, c] of catByUpper.entries()) {
    const children = itemsByCatUpper.get(cUpper) || [];
    const catPathParts = [c.depth1, c.depth2, c.depth3, c.depth4, c.depth5, c.depth6, c.depth7].filter(Boolean);
    if (children.length > 0) {
      for (const ch of children) {
        const pathParts =
          catPathParts[catPathParts.length - 1] === ch.leafLabel ? catPathParts : [...catPathParts, ch.leafLabel];
        assignableLeafByUpper.set(ch.item_id.toUpperCase(), {
          code: ch.item_id,
          category_id: c.category_id,
          leafName: ch.leafLabel,
          fullPath: pathParts.join(" > "),
          isDepth6Leaf: ch.isDepth6Leaf,
          inMasterItem: true,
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
        inMasterItem: false,
      });
    }
  }

  // 중단원 버킷 (MacroUnits)
  const macroMap = new Map();
  const macroKeyByCatUpper = new Map();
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
    macroKeyByCatUpper.set(cUpper, bucket.unitKey);
    const topicHint = String(c.depth5 || c.depth6 || "").trim();
    if (topicHint && bucket.sampleTopics.size < 6) bucket.sampleTopics.add(topicHint);
    const ch = itemsByCatUpper.get(cUpper) || [];
    bucket.leafCount += Math.max(1, ch.length);
  }

  const macroUnits = Array.from(macroMap.values());
  const macroByKey = new Map(macroUnits.map((u) => [u.unitKey, u]));

  const thkByUpper = new Map();
  for (const t of (rawThks || []).filter((x) => x.is_active !== false)) {
    const tid = String(t.category_id || "").trim();
    if (!tid) continue;
    const fp = String(t.full_path || "").trim() || [t.depth1, t.depth2, t.depth3].filter(Boolean).join(" > ");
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
    macroKeyByCatUpper,
    thkByUpper,
    thkGuideText,
  };
}

/**
 * 후보 말단 목록. 긴 코드(E211-01-05-007 ≈ 8~10토큰) 대신 짧은 번호(L12)로 보여 주고 되돌려 받음.
 * (학년·학기는 중단원 제목에 이미 들어 있음)
 */
function buildCandidateLeafGuide(taxIndex, unitKeys) {
  const lines = [];
  const idToCode = new Map();
  const codeToId = new Map();
  let seq = 1;
  const addLeaf = (code, label, indent) => {
    const id = `L${seq++}`;
    idToCode.set(id, code);
    codeToId.set(code.toUpperCase(), id);
    lines.push(`${indent}- ${id}: ${label}`);
  };

  for (const uk of unitKeys) {
    const bucket = taxIndex.macroByKey.get(uk);
    if (!bucket) continue;
    lines.push(`## ${bucket.depth2} > ${bucket.depth3} > ${bucket.depth4}`);

    for (const cUpper of bucket.categoryUppers) {
      const cat = taxIndex.catByUpper.get(cUpper);
      if (!cat) continue;
      const children = taxIndex.itemsByCatUpper.get(cUpper) || [];
      const subHeaderParts = [cat.depth5, cat.depth6, cat.depth7].filter(Boolean);
      const subHeader = subHeaderParts.join(" > ") || cat.depth4 || cat.depth3;

      if (children.length === 0) {
        addLeaf(cat.category_id, subHeader, " ");
      } else {
        lines.push(` [${subHeader}]`);
        for (const ch of children) addLeaf(ch.item_id, ch.leafLabel, "  ");
      }
    }
  }
  return { text: lines.join("\n"), idToCode, codeToId };
}

/** 모델이 돌려준 값(L12 또는 실제 코드)을 실제 코드로 변환 */
function mapGuideIdToCode(raw, guide) {
  const s = String(raw || "").trim();
  const m = s.match(/^L\s*(\d+)$/i) || s.match(/\bL(\d+)\b/i);
  if (m) return guide.idToCode.get(`L${m[1]}`) || "";
  return s;
}

/**
 * 말단 코드 엄격 해석.
 * 상위 단원 코드(하위 세부유형이 있는 category_id)나 오타 코드는 「첫 번째 세부유형」으로 바꾸지 않고 null 을 돌려줌.
 * (예전 버전은 첫 번째 하위 코드로 자동 대체해서 잘못된 코드가 조용히 들어갈 수 있었음)
 */
function resolveLeafCodeStrict(rawCode, taxIndex) {
  const tok = sanitizeCode(rawCode);
  if (!tok) return null;
  return taxIndex.assignableLeafByUpper.get(tok) || null;
}

function classifyCodeIssue(rawCode, taxIndex) {
  const tok = sanitizeCode(rawCode);
  if (!tok) return "EMPTY";
  if (taxIndex.assignableLeafByUpper.has(tok)) return "";
  if (taxIndex.catByUpper.has(tok)) return "PARENT_CODE";
  return "UNKNOWN_CODE";
}

/** 임의의 코드(말단·상위·오타)에서 소속 category_id(대문자)를 찾음 */
function resolveCategoryUpperForCode(rawCode, taxIndex) {
  const tok = sanitizeCode(rawCode);
  if (!tok) return "";
  const item = taxIndex.itemByUpper.get(tok);
  if (item) return item.category_id.toUpperCase();
  if (taxIndex.catByUpper.has(tok)) return tok;
  const parts = tok.replace(/_/g, "-").split("-");
  for (let cut = parts.length - 1; cut >= 2; cut--) {
    const cand = parts.slice(0, cut).join("-");
    if (taxIndex.catByUpper.has(cand)) return cand;
  }
  return "";
}

function describeCodeForPrompt(rawCode, taxIndex) {
  const tok = sanitizeCode(rawCode);
  if (!tok) return null;
  const leaf = taxIndex.assignableLeafByUpper.get(tok);
  if (leaf) return { code: leaf.code, label: leaf.fullPath, kind: "말단" };
  const cat = taxIndex.catByUpper.get(tok);
  if (cat) {
    const p = [cat.depth1, cat.depth2, cat.depth3, cat.depth4, cat.depth5, cat.depth6, cat.depth7].filter(Boolean);
    return { code: cat.category_id, label: `${p.join(" > ")} (상위 분류 — 하위 세부유형 미지정)`, kind: "상위" };
  }
  return { code: tok, label: "(분류표에 없는 코드)", kind: "미등록" };
}

function resolveThkCode(rawCode, taxIndex) {
  if (!rawCode) return null;
  const m = String(rawCode).match(/THK-\d{2}(?:-\d{2}){0,2}/i);
  if (!m) return null;
  return taxIndex.thkByUpper.get(m[0].toUpperCase()) || null;
}

// ============================================================================
// 같은 쪽 발문 문맥 (기존 taxonomy_id 는 절대 노출하지 않음)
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

function buildCleanTextContextMap(targets, allRows) {
  const targetBooks = new Set(targets.map(bookNameOf).filter(Boolean));
  const byBook = new Map();
  for (const r of allRows) {
    if (isHiddenRow(r)) continue;
    const b = bookNameOf(r);
    if (!b || !targetBooks.has(b)) continue;
    if (!byBook.has(b)) byBook.set(b, []);
    byBook.get(b).push(r);
  }

  const byBookAndPage = new Map();
  for (const [b, list] of byBook.entries()) {
    const pMap = new Map();
    for (const r of sortBookQuestions(list)) {
      const p = parsePageNum(r);
      if (!pMap.has(p)) pMap.set(p, []);
      pMap.get(p).push(r);
    }
    byBookAndPage.set(b, pMap);
  }

  const reflectionRe = /(인상적인 내용|고른 이유는 무엇|잊지 않아야 할 것|느낀 점|스스로 평가|단원을 마치며)/;
  const contextByQid = new Map();

  for (const q of targets) {
    const qText = String(q.question || "").trim();
    const isShortSub = qText.length < 35 || (Number(q.sub_num) > 0 && qText.length < 60);
    if (!isShortSub && !reflectionRe.test(qText)) continue;

    const pMap = byBookAndPage.get(bookNameOf(q));
    if (!pMap) continue;
    const myPage = parsePageNum(q);
    const samePage = pMap.get(myPage) || [];

    const siblings = samePage
      .filter((x) => x.question_id !== q.question_id && String(x.question || "").trim().length >= 10)
      .sort((a, b2) => {
        const sameMainA = String(a.question_number || "") === String(q.question_number || "") ? 0 : 1;
        const sameMainB = String(b2.question_number || "") === String(q.question_number || "") ? 0 : 1;
        return sameMainA - sameMainB;
      })
      .slice(0, 3);

    if (siblings.length > 0) {
      const hint = siblings
        .map((x) => `#${x.question_number || ""}${x.sub_num ? `(${x.sub_num})` : ""}: ${truncate(x.question, 120)}`)
        .join(" / ");
      contextByQid.set(q.question_id, `동일 쪽(${myPage}쪽) 연결 문항 발문 참고: ${hint}`);
    }
  }

  return contextByQid;
}

// ============================================================================
// 누락 이미지 보강 (raw_source_tags → textbook_question.raw_metadata → 공통 발문 부모)
// ============================================================================
async function hydrateImagesForTargets(targets, allById) {
  const hasImg = (v) => Boolean(v && String(v).trim() && String(v) !== "null" && String(v) !== "undefined");

  for (const q of targets) {
    if (hasImg(q.image_url)) continue;
    const tags = asObject(q.raw_source_tags);
    if (!tags.image_deleted && hasImg(tags.image_url)) q._effective_img1 = tags.image_url;
  }

  const stillMissing = targets.filter((q) => !hasImg(q.image_url) && !hasImg(q._effective_img1));
  if (stillMissing.length === 0) return;

  const ids = stillMissing.map((q) => q.question_id);
  const tqImgByQid = new Map();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const { data: tqRows } = await supabase
      .from("textbook_question")
      .select("question_id, raw_metadata")
      .in("question_id", chunk);
    for (const r of tqRows || []) {
      const rm = asObject(r?.raw_metadata);
      if (!rm.image_deleted && hasImg(rm.image_url)) tqImgByQid.set(String(r.question_id).trim(), rm.image_url);
    }
  }
  for (const q of stillMissing) {
    const hit = tqImgByQid.get(q.question_id);
    if (hit) {
      q._effective_img1 = hit;
      continue;
    }
    if (q.parent_question_id && Number(q.sub_num) > 0) {
      const p = allById.get(String(q.parent_question_id).trim());
      if (p && p.book_name === q.book_name && hasImg(p.image_url)) q._effective_img1 = p.image_url;
    }
  }
}

function getEffectiveImg1(q) {
  const raw = q._effective_img1 || q.image_url;
  return raw && String(raw).trim() && String(raw) !== "null" ? String(raw).trim() : "";
}

function getEffectiveImg2(q) {
  const raw = q.image_2_url;
  return raw && String(raw).trim() && String(raw) !== "null" ? String(raw).trim() : "";
}

/** 발문만으로는 시각 자료 내용을 알기 어려운 문항 (1단계 단원 고르기에서만 이미지를 붙임) */
function isWeakTextQuestion(q) {
  const qText = String(q.question || "").replace(/\[그림\s*정보\s*:[^\]]*\]/g, "").trim();
  const vd = String(q.visual_desc || "").trim();
  const hasInlineVisualInfo = /\[그림\s*정보\s*:/.test(String(q.question || ""));
  return qText.length < 40 && vd.length < 15 && !hasInlineVisualInfo;
}

// ============================================================================
// 이미지 로더 (URL 단위 메모리 캐시)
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
    const part = { inlineData: { mimeType, data: Buffer.from(arrayBuf).toString("base64") } };
    if (imageMemoryCache.size > 400) {
      const oldestKey = imageMemoryCache.keys().next().value;
      if (oldestKey) imageMemoryCache.delete(oldestKey);
    }
    imageMemoryCache.set(cleanUrl, part);
    return part;
  } catch {
    imageMemoryCache.set(cleanUrl, null);
    return null;
  }
}

/**
 * 프롬프트 parts 구성
 * - textParts: [변하지 않는 앞부분(규칙·사고력 분류표), 교재·후보 목록, 문항 목록] 순서 → Gemini 자동 캐시(앞부분 일치) 할인 적용
 * - 같은 그림을 여러 문항이 공유하면 한 번만 보내고 해당 question_id 들을 함께 표시
 */
async function buildPromptParts(textParts, batchQuestions, imagePolicy) {
  const parts = textParts.filter(Boolean).map((t) => ({ text: t }));
  if (imagePolicy === "none") return parts;

  const qidsByUrl = new Map();
  for (const q of batchQuestions) {
    if (imagePolicy === "weak-text-only" && !isWeakTextQuestion(q)) continue;
    for (const [slot, url] of [
      [1, getEffectiveImg1(q)],
      [2, getEffectiveImg2(q)],
    ]) {
      if (!url) continue;
      const key = getCleanImageUrl(url);
      if (!key) continue;
      if (!qidsByUrl.has(key)) qidsByUrl.set(key, []);
      qidsByUrl.get(key).push(`${q.question_id}${slot === 2 ? "(그림2)" : ""}`);
    }
  }

  for (const [url, qids] of qidsByUrl.entries()) {
    const imgPart = await fetchImageInlinePart(url);
    if (!imgPart) continue;
    parts.push({ text: `\n[첨부 이미지 — question_id: ${qids.join(", ")}]` });
    parts.push(imgPart);
  }
  return parts;
}

// ============================================================================
// Gemini 호출기 (모델별 폴백 · thinking 모드 기억 · 모델별 토큰 집계)
// ============================================================================
const tokenStatsByModel = new Map();

function addTokenStats(model, u) {
  const s = tokenStatsByModel.get(model) || { calls: 0, prompt: 0, cached: 0, output: 0, thought: 0 };
  s.calls++;
  s.prompt += Number(u.promptTokenCount || 0);
  s.cached += Number(u.cachedContentTokenCount || 0);
  s.output += Number(u.candidatesTokenCount || 0);
  s.thought += Number(u.thoughtsTokenCount || 0);
  tokenStatsByModel.set(model, s);
}

function printTokenStats() {
  for (const [model, s] of tokenStatsByModel.entries()) {
    console.log(
      `- ${model}: 호출 ${s.calls.toLocaleString()}회 | 입력 ${s.prompt.toLocaleString()} (캐시 ${s.cached.toLocaleString()}) | 출력+사고 ${(s.output + s.thought).toLocaleString()} 토큰`
    );
  }
}

/** 진행 로그용: 문항당 평균 토큰 (비용 추이 확인) */
function tokenPerQuestionText(doneCount) {
  if (!doneCount) return "";
  let p = 0;
  let o = 0;
  for (const s of tokenStatsByModel.values()) {
    p += s.prompt;
    o += s.output + s.thought;
  }
  return ` | 문항당 입력 ${Math.round(p / doneCount).toLocaleString()} · 출력 ${Math.round(o / doneCount).toLocaleString()} 토큰`;
}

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

function fallbackModelFor(model) {
  return /lite/i.test(model) ? "gemini-2.5-flash-lite" : "gemini-2.5-flash";
}

const preferredThinkingModeByModel = new Map();
const mediaResUnsupportedModels = new Set();

/** 모델별 기본 사고 수준: 경량 모델은 최소(MINIMAL), 검증 모델은 낮음(LOW) */
function thinkingLevelFor(model, isRetry = false) {
  if (/lite/i.test(model)) return isRetry ? "LOW" : "MINIMAL";
  return isRetry ? "MEDIUM" : "LOW";
}

async function callGeminiJson({ model, parts, responseSchema, thinkingLevel = "LOW", maxOutputTokens = 8192 }) {
  let activeModel = model;
  const fallback = fallbackModelFor(model);
  // 사고(thinking) 설정을 빼면 Gemini 3 계열은 기본 사고를 켜서 출력 토큰이 크게 늘어남 → 항상 명시적으로 지정
  const defaultModes = () => ["LEVEL", "BUDGET", "NONE"];
  let modes = preferredThinkingModeByModel.has(activeModel)
    ? [preferredThinkingModeByModel.get(activeModel), "NONE"]
    : defaultModes();
  let modeIdx = 0;

  for (let attempt = 1; attempt <= 6; attempt++) {
    const mode = modes[Math.min(modeIdx, modes.length - 1)];
    const generationConfig = {
      responseMimeType: "application/json",
      maxOutputTokens,
      temperature: 0.05,
    };
    if (responseSchema) generationConfig.responseSchema = responseSchema;
    if (mode === "LEVEL") generationConfig.thinkingConfig = { thinkingLevel };
    else if (mode === "BUDGET") generationConfig.thinkingConfig = { thinkingBudget: thinkingLevel === "MINIMAL" ? 0 : 512 };
    if (!mediaResUnsupportedModels.has(activeModel) && ["LOW", "MEDIUM", "HIGH"].includes(MEDIA_RES)) {
      generationConfig.mediaResolution = `MEDIA_RESOLUTION_${MEDIA_RES}`;
    }

    try {
      const res = await fetch(`${GEMINI_API_BASE}/models/${activeModel}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
        body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig }),
        signal: AbortSignal.timeout(120000),
      });

      const rawJson = await res.json().catch(() => ({}));
      if (res.ok) {
        preferredThinkingModeByModel.set(activeModel, mode);
        addTokenStats(activeModel, rawJson?.usageMetadata || {});
        const candParts = rawJson?.candidates?.[0]?.content?.parts || [];
        const nonThought = candParts.filter((p) => !p?.thought && typeof p?.text === "string").map((p) => p.text);
        const text =
          nonThought.length > 0
            ? nonThought.join("")
            : candParts.filter((p) => typeof p?.text === "string").map((p) => p.text).join("");
        return safeParseJson(text);
      }

      const errMsg = String(rawJson?.error?.message || `HTTP ${res.status}`);
      if (res.status === 404 && activeModel !== fallback) {
        console.warn(`  ⚠️ 모델 ${activeModel} 사용 불가 → ${fallback} 로 전환`);
        activeModel = fallback;
        modes = defaultModes();
        modeIdx = 0;
        continue;
      }
      if (res.status === 400 && /media.?resolution/i.test(errMsg) && !mediaResUnsupportedModels.has(activeModel)) {
        mediaResUnsupportedModels.add(activeModel);
        attempt--;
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
// 프롬프트 공통 조각
// ============================================================================
function buildQuestionPromptItem(q, neighborTextCtx, extra = null) {
  const solParts = [q.step_1_concept, q.step_2_approach, q.step_3_process, q.explanation, q.solution]
    .filter((x) => x && String(x).trim())
    .map((x) => truncate(x, 180));

  const obj = {
    question_id: q.question_id,
    page: parsePageNum(q) === 99999 ? null : parsePageNum(q),
    q_num: `${q.question_number || ""}${q.sub_num ? `(${q.sub_num})` : ""}`,
    question: truncate(q.question, 900),
  };
  if (q.question_2 && String(q.question_2).trim()) obj.question_2 = truncate(q.question_2, 300);
  if (q.visual_desc && String(q.visual_desc).trim()) obj.visual_desc = truncate(q.visual_desc, 300);
  if (q.options) obj.options = truncate(typeof q.options === "string" ? q.options : JSON.stringify(q.options), 220);
  if (q.answer && String(q.answer).trim()) obj.answer = truncate(q.answer, 120);
  if (solParts.length > 0) obj.solution_hint = truncate(solParts.join(" "), 260);
  if (neighborTextCtx) obj.same_page_text_hint = neighborTextCtx;
  if (extra) Object.assign(obj, extra);
  return obj;
}

const LEAF_RULES_TEXT = `당신은 대한민국 수학 교재 집필팀의 세부유형(말단 분류) 정밀 판정 위원입니다.

### [절대 준수 규칙]
1. 후보 목록의 「- L번호: 설명」 줄 중 하나를 골라 그 L번호(예: "L12")만 반환하십시오. 학년·학기 코드(E51 등), 제목 문구, 설명 문장, 목록에 없는 번호는 절대 반환하지 마십시오.
2. 시각 자료와 소재를 엄격히 구분하십시오. 달력(몇 월 며칠·요일·일주일)과 시계(몇 시 몇 분·시간의 합과 차), 세 자리 수와 네 자리 수, 덧셈과 뺄셈처럼 문항이 실제로 묻는 대상과 풀이 단계가 일치하는 것을 고르십시오.
3. 문항 속 수의 크기(두 자리/세 자리/네 자리 수 등)와 학기를 확인하고, 교재 학기와 다른 학기(목록 제목의 「O학년 O학기」)는 문항 내용이 명백히 그 학기일 때만 고르십시오.`;

// ============================================================================
// 1단계(단원 고르기) / 2단계(말단 코드 고르기)
// ============================================================================
function getCandidateMacrosForBook(taxIndex, bookName) {
  const allowedPrefixes = getAllowedSemesterPrefixesForBook(bookName);
  const candidates =
    allowedPrefixes && allowedPrefixes.length > 0
      ? taxIndex.macroUnits.filter((u) => allowedPrefixes.includes(u.semesterPrefix))
      : taxIndex.macroUnits;
  return candidates.length > 0 ? candidates : taxIndex.macroUnits;
}

async function runStage1MacroRouting(batch, taxIndex, contextByQid, model) {
  const sampleBook = bookNameOf(batch[0]);
  const gradeHint = inferSoftBookGradeHint(sampleBook);
  const activeMacros = getCandidateMacrosForBook(taxIndex, sampleBook);
  const allowedUnitKeySet = new Set(activeMacros.map((u) => u.unitKey));
  const macroGuideBlock = activeMacros
    .map((u) => {
      const topics = Array.from(u.sampleTopics).join(", ");
      return `${u.unitKey} [${u.semesterPrefix}]: ${u.depth1} > ${u.depth2} > ${u.depth3} > ${u.depth4}${topics ? ` (${topics})` : ""}`;
    })
    .join("\n");

  const itemsPayload = batch.map((q) => buildQuestionPromptItem(q, contextByQid.get(q.question_id)));

  const staticPart = `당신은 대한민국 초·중·고 수학 교육과정 단원 라우터입니다.
각 문항의 실제 수학 개념과 시각 자료(시계 vs 달력, 도형 종류, 표·그래프 종류 등)에 가장 정확히 맞는 중단원 코드(unitKey)를 정확도 순으로 2개씩 고르십시오.
- 발문이 짧은 문항은 첨부 이미지를 직접 보고 판단하십시오.
- 사고력·문장제·퍼즐 문항도 실제 풀이에 쓰이는 핵심 교과 단원으로 고르십시오.`;
  const variablePart = `### [교재]\n${sampleBook || "(미상)"} — ${gradeHint}\n\n### [허용 단원 목록]\n${macroGuideBlock}`;
  const itemsPart = `### [라우팅할 문항 목록]\n${JSON.stringify(itemsPayload)}`;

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

  const parts = await buildPromptParts([staticPart, variablePart, itemsPart], batch, "weak-text-only");
  const res = await callGeminiJson({ model, parts, responseSchema: schema, thinkingLevel: thinkingLevelFor(model), maxOutputTokens: 4096 });

  const outMap = new Map();
  if (Array.isArray(res)) {
    for (const r of res) {
      const qid = String(r?.question_id || "").trim();
      if (!qid) continue;
      const validKeys = (r.unit_keys || [])
        .map((k) => String(k || "").trim().toUpperCase())
        .filter((k) => allowedUnitKeySet.has(k));
      if (validKeys.length > 0) outMap.set(qid, validKeys.slice(0, 2));
    }
  }

  const fallbackKeys = activeMacros.slice(0, 2).map((u) => u.unitKey);
  for (const q of batch) {
    if (!outMap.has(q.question_id)) outMap.set(q.question_id, fallbackKeys);
  }
  return outMap;
}

async function runStage2LeafClassification(subBatch, unionUnitKeys, taxIndex, contextByQid, model, isRetry = false) {
  const sampleBook = bookNameOf(subBatch[0]);
  const gradeHint = inferSoftBookGradeHint(sampleBook);
  const guide = buildCandidateLeafGuide(taxIndex, unionUnitKeys);
  const guideText = guide.text;
  // 사고력(THK) 분류는 --with-thk 일 때, 비어 있는 문항이 있을 때만 포함 (기존 thk_taxonomy_id 는 항상 보존)
  const needThk = WITH_THK && subBatch.some((q) => !resolveThkCode(q.thk_taxonomy_id, taxIndex));
  const itemsPayload = subBatch.map((q) => buildQuestionPromptItem(q, contextByQid.get(q.question_id)));

  const staticPart = needThk
    ? `${LEAF_RULES_TEXT}\n4. 사고력·추론 문항은 [사고력(THK) 분류표]에서 thk_taxonomy_id 를 고르고, 단순 교과 연산이면 "" 로 두십시오.\n\n### [사고력(THK) 분류표]\n${taxIndex.thkGuideText}`
    : `${LEAF_RULES_TEXT}\n4. thk_taxonomy_id 는 "" 로 두십시오.`;
  const variablePart = `### [교재]\n${sampleBook || "(미상)"} — ${gradeHint}\n\n### [교과 세부유형 후보 목록]\n${guideText}`;
  const itemsPart = `### [분류할 대상 문항]\n${JSON.stringify(itemsPayload)}`;

  const schema = {
    type: "ARRAY",
    items: {
      type: "OBJECT",
      properties: {
        question_id: { type: "STRING" },
        taxonomy_id: { type: "STRING" },
        sub_taxonomy_id: { type: "STRING" },
        thk_taxonomy_id: { type: "STRING" },
      },
      required: ["question_id", "taxonomy_id", "thk_taxonomy_id"],
    },
  };

  const parts = await buildPromptParts([staticPart, variablePart, itemsPart], subBatch, "all");
  const res = await callGeminiJson({
    model,
    parts,
    responseSchema: schema,
    thinkingLevel: thinkingLevelFor(model, isRetry),
    maxOutputTokens: 4096,
  });
  if (!Array.isArray(res)) return [];
  // L번호 → 실제 코드
  return res.map((r) => ({
    ...r,
    taxonomy_id: mapGuideIdToCode(r?.taxonomy_id, guide),
    sub_taxonomy_id: r?.sub_taxonomy_id ? mapGuideIdToCode(r.sub_taxonomy_id, guide) : "",
  }));
}

function splitIntoSubBatches(batch, unitKeysByQid, taxIndex, imgMax, textMax) {
  const subBatches = [];
  let curQs = [];
  let curUnits = new Set();
  let curLeafCount = 0;
  let curImgs = 0;

  for (const q of batch) {
    let uks = unitKeysByQid.get(q.question_id) || [];
    // 두 단원을 합치면 상한을 넘는 문항은 대표 단원 하나만 사용
    if (uks.length > 1 && uks.reduce((s, uk) => s + (taxIndex.macroByKey.get(uk)?.leafCount || 0), 0) > MAX_LEAVES_PER_CALL) {
      uks = [uks[0]];
      unitKeysByQid.set(q.question_id, uks);
    }
    let addedLeaves = 0;
    for (const uk of uks) {
      if (!curUnits.has(uk)) addedLeaves += taxIndex.macroByKey.get(uk)?.leafCount || 0;
    }
    const hasImg = Boolean(getEffectiveImg1(q));
    const maxLen = curImgs > 0 || hasImg ? imgMax : textMax;
    if (curQs.length > 0 && (curLeafCount + addedLeaves > MAX_LEAVES_PER_CALL || curQs.length >= maxLen)) {
      subBatches.push({ qs: curQs, unitKeys: Array.from(curUnits) });
      curQs = [];
      curUnits = new Set();
      curLeafCount = 0;
      curImgs = 0;
    }
    curQs.push(q);
    if (hasImg) curImgs++;
    for (const uk of uks) {
      if (!curUnits.has(uk)) {
        curUnits.add(uk);
        curLeafCount += taxIndex.macroByKey.get(uk)?.leafCount || 0;
      }
    }
  }
  if (curQs.length > 0) subBatches.push({ qs: curQs, unitKeys: Array.from(curUnits) });
  return subBatches;
}

/**
 * 한 배치(같은 교재)를 끝까지 분류.
 * 반환: Map<question_id, { leaf | null, raw, issue }>
 *  - leaf 가 null 이면 issue 에 사유(PARENT_CODE / UNKNOWN_CODE / EMPTY)가 들어감 (자동 대체 없음)
 */
async function classifyQuestionBatch(batch, taxIndex, contextByQid, model) {
  const sampleBook = bookNameOf(batch[0]);
  const candidateMacros = getCandidateMacrosForBook(taxIndex, sampleBook);
  const candidateLeafTotal = candidateMacros.reduce((s, u) => s + u.leafCount, 0);
  const allowedPrefs = getAllowedSemesterPrefixesForBook(sampleBook);

  // 교재 학기 범위의 후보가 적으면 1단계를 건너뛰고 바로 말단 코드를 고름 (호출·이미지 전송 절반)
  let unitKeysByQid;
  if (allowedPrefs && candidateLeafTotal <= DIRECT_LEAF_LIMIT) {
    const allKeys = candidateMacros.map((u) => u.unitKey);
    unitKeysByQid = new Map(batch.map((q) => [q.question_id, allKeys]));
  } else {
    unitKeysByQid = await runStage1MacroRouting(batch, taxIndex, contextByQid, model);
  }

  // 같은 대표 단원을 고른 문항끼리 모아야 한 번의 호출에 여러 문항이 들어감 (후보 목록 비용 분담)
  const sortedBatch = [...batch].sort((a, b) => {
    const ka = (unitKeysByQid.get(a.question_id) || [""])[0];
    const kb = (unitKeysByQid.get(b.question_id) || [""])[0];
    return ka.localeCompare(kb);
  });
  const subBatches = splitIntoSubBatches(sortedBatch, unitKeysByQid, taxIndex, 8, 20);
  const resolvedByQid = new Map();

  for (const sb of subBatches) {
    const rawResults = await runStage2LeafClassification(sb.qs, sb.unitKeys, taxIndex, contextByQid, model, false);
    const rMap = new Map();
    for (const r of rawResults) {
      if (r?.question_id) rMap.set(String(r.question_id).trim(), r);
    }

    const needRetry = [];
    for (const q of sb.qs) {
      const r = rMap.get(q.question_id);
      const leaf = r ? resolveLeafCodeStrict(r.taxonomy_id, taxIndex) : null;
      if (leaf) resolvedByQid.set(q.question_id, { raw: r, leaf, issue: "" });
      else needRetry.push(q);
    }

    // 재시도는 같은 후보 목록으로 1회만 (단원 다시 고르기는 하지 않음 — 그래도 안 되면 2차 검증에서 처리)
    if (needRetry.length > 0) {
      const retryResults = await runStage2LeafClassification(needRetry, sb.unitKeys, taxIndex, contextByQid, model, true);
      const rrMap = new Map();
      for (const r of retryResults) {
        if (r?.question_id) rrMap.set(String(r.question_id).trim(), r);
      }
      for (const q of needRetry) {
        const r = rrMap.get(q.question_id) || rMap.get(q.question_id) || {};
        const leaf = resolveLeafCodeStrict(r.taxonomy_id, taxIndex);
        resolvedByQid.set(q.question_id, {
          raw: r,
          leaf,
          issue: leaf ? "" : classifyCodeIssue(r.taxonomy_id, taxIndex),
          retried: true,
        });
      }
    }
  }

  return resolvedByQid;
}

// ============================================================================
// 2차 검증 (기존 코드 A vs 1차 판정 B 를 보고 검증 모델이 최종 결정)
// ============================================================================
async function runVerifyAdjudication(subBatch, unitKeys, candidatesByQid, taxIndex, contextByQid, model) {
  const sampleBook = bookNameOf(subBatch[0]);
  const gradeHint = inferSoftBookGradeHint(sampleBook);
  const guide = buildCandidateLeafGuide(taxIndex, unitKeys);
  const guideText = guide.text;
  const showCandidate = (c) => {
    if (!c) return "(없음)";
    const id = guide.codeToId.get(String(c.code).toUpperCase());
    return id ? id : c.label;
  };

  const itemsPayload = subBatch.map((q) => {
    const c = candidatesByQid.get(q.question_id) || {};
    return buildQuestionPromptItem(q, contextByQid.get(q.question_id), {
      candidate_A_existing: showCandidate(c.a),
      candidate_B_first_pass: showCandidate(c.b),
    });
  });

  const staticPart = `${LEAF_RULES_TEXT}
4. 각 문항에는 후보 A(현재 DB의 기존 분류)와 후보 B(1차 AI 판정)가 함께 주어집니다. 두 후보 모두 틀릴 수 있습니다.
   후보에 끌려가지 말고, 발문·첨부 이미지·정답·풀이를 직접 분석해 아래 목록에서 가장 정확한 말단 코드 1개를 고르십시오.
   A나 B가 맞으면 그 L번호를, 둘 다 틀렸으면 목록 안의 다른 L번호를 고르십시오. (후보가 L번호 대신 설명으로 주어진 것은 목록에 없는 상위 분류입니다.)
   목록 안에 맞는 단원이 아예 없으면 taxonomy_id 에 "NONE" 을 반환하십시오.`;
  const variablePart = `### [교재]\n${sampleBook || "(미상)"} — ${gradeHint}\n\n### [교과 세부유형 후보 목록]\n${guideText}`;
  const itemsPart = `### [판정할 문항]\n${JSON.stringify(itemsPayload)}`;

  const schema = {
    type: "ARRAY",
    items: {
      type: "OBJECT",
      properties: {
        question_id: { type: "STRING" },
        taxonomy_id: { type: "STRING" },
      },
      required: ["question_id", "taxonomy_id"],
    },
  };

  const parts = await buildPromptParts([staticPart, variablePart, itemsPart], subBatch, "all");
  const res = await callGeminiJson({ model, parts, responseSchema: schema, thinkingLevel: thinkingLevelFor(model), maxOutputTokens: 4096 });
  const out = new Map();
  if (Array.isArray(res)) {
    for (const r of res) {
      const qid = String(r?.question_id || "").trim();
      if (!qid) continue;
      const rawVal = String(r?.taxonomy_id || "").trim();
      out.set(qid, { ...r, taxonomy_id: /^NONE$/i.test(rawVal) ? "NONE" : mapGuideIdToCode(rawVal, guide) });
    }
  }
  return out;
}

/** 검증 모델의 최종 결정 → 상태 판정 */
function finalizeVerdict(q, finalLeaf, existingRaw, liteCode) {
  const book = bookNameOf(q);
  if (!finalLeaf) return { status: "REVIEW_FLAGGED", reason: "UNRESOLVED" };

  const code = finalLeaf.code.toUpperCase();
  const oldTax = sanitizeCode(existingRaw);
  const oldItem = sanitizeCode(q.item_id);

  if (oldTax && code === oldTax) {
    if (finalLeaf.inMasterItem && oldItem !== code) return { status: "AUTO_APPLY", reason: "KEEP_EXISTING_ITEM_SYNC" };
    return { status: "UNCHANGED", reason: "KEEP_EXISTING" };
  }

  const reason = liteCode && code === String(liteCode).toUpperCase() ? "AGREE_FIRST_PASS" : "VERIFIER_OWN";

  // 학년 가드: 교재 학기 범위 밖이거나(판단 가능 시), 판단 불가 교재에서 기존과 학년이 다르면 검수로 분리
  const allowed = isCodeAllowedForBook(code, book);
  if (allowed === false) return { status: "REVIEW_FLAGGED", reason: `${reason}_OUT_OF_BOOK_GRADE` };
  if (allowed === null) {
    const oldGrade = extractGradeCodeFromCode(oldTax);
    const newGrade = extractGradeCodeFromCode(code);
    if (oldGrade && newGrade && oldGrade !== newGrade) return { status: "REVIEW_FLAGGED", reason: `${reason}_CROSS_GRADE` };
  }

  return { status: "AUTO_APPLY", reason };
}

// ============================================================================
// 결정 기록(JSONL) 읽기 · 병합
// ============================================================================
function readJsonlMap(filePath) {
  const map = new Map();
  if (!fs.existsSync(filePath)) return map;
  const content = fs.readFileSync(filePath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj?.question_id) map.set(String(obj.question_id), obj);
    } catch {}
  }
  return map;
}

/**
 * 1차 스캔 기록 정규화 (예전 버전 기록 호환)
 * 예전 버전은 상위 코드를 「첫 번째 하위 코드」로 자동 대체했고 학년 변경도 자동 반영으로 분류했으므로,
 * 기존 코드와 다른 예전 기록은 모두 2차 검증 대상으로 돌림.
 */
function normalizeScanRecord(d) {
  if (d.pass === "first") return d;
  const oldTax = sanitizeCode(d.old_taxonomy_id);
  const newTax = sanitizeCode(d.new_taxonomy_id);
  if (d.status === "UNCHANGED") return { ...d, pass: "first", change_reason: "EXACT_MATCH" };
  if (oldTax && newTax && oldTax === newTax) {
    return { ...d, pass: "first", status: "AUTO_APPLY", change_reason: "ITEM_SYNC_ONLY" };
  }
  return { ...d, pass: "first", status: "NEEDS_VERIFY", change_reason: `LEGACY_${d.change_reason || "CHANGED"}` };
}

function loadScanMap() {
  const raw = readJsonlMap(SCAN_JSONL_PATH);
  const out = new Map();
  for (const [k, v] of raw.entries()) out.set(k, normalizeScanRecord(v));
  return out;
}

function loadAppliedSet() {
  const set = new Set();
  if (!fs.existsSync(APPLIED_JSONL_PATH)) return set;
  for (const line of fs.readFileSync(APPLIED_JSONL_PATH, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      if (obj?.question_id && obj?.applied) set.add(String(obj.question_id));
    } catch {}
  }
  return set;
}

/** 최종 결정 = 2차 검증 기록이 있으면 그것, 없으면 1차 기록 */
function buildFinalDecisionMap() {
  const scanMap = loadScanMap();
  const verifyMap = readJsonlMap(VERIFY_JSONL_PATH);
  const finalMap = new Map(scanMap);
  for (const [k, v] of verifyMap.entries()) finalMap.set(k, v);
  return { scanMap, verifyMap, finalMap };
}

function isApplicableDecision(d) {
  if (!d?.new_taxonomy_id) return false;
  if (d.status === "AUTO_APPLY") {
    if (d.pass === "first") return d.change_reason === "ITEM_SYNC_ONLY";
    if (ONLY_AGREED) return d.change_reason === "AGREE_FIRST_PASS" || d.change_reason === "KEEP_EXISTING_ITEM_SYNC";
    return true;
  }
  if (d.status === "REVIEW_FLAGGED" && INCLUDE_FLAGGED && d.pass === "verify") return true;
  return false;
}

function writeSummaryAndFlaggedFiles() {
  const { scanMap, verifyMap, finalMap } = buildFinalDecisionMap();
  const appliedSet = loadAppliedSet();

  const summary = {
    updatedAt: new Date().toISOString(),
    firstPass: { total: scanMap.size, UNCHANGED: 0, ITEM_SYNC_ONLY: 0, NEEDS_VERIFY: 0 },
    verify: { total: verifyMap.size, byReason: {}, byStatus: {} },
    pendingVerify: 0,
    final: { UNCHANGED: 0, AUTO_APPLY: 0, REVIEW_FLAGGED: 0 },
    appliedToDb: appliedSet.size,
    pendingApply: 0,
  };

  for (const d of scanMap.values()) {
    if (d.status === "UNCHANGED") summary.firstPass.UNCHANGED++;
    else if (d.status === "AUTO_APPLY") summary.firstPass.ITEM_SYNC_ONLY++;
    else summary.firstPass.NEEDS_VERIFY++;
    if (d.status === "NEEDS_VERIFY" && !verifyMap.has(d.question_id)) summary.pendingVerify++;
  }
  for (const d of verifyMap.values()) {
    summary.verify.byReason[d.change_reason] = (summary.verify.byReason[d.change_reason] || 0) + 1;
    summary.verify.byStatus[d.status] = (summary.verify.byStatus[d.status] || 0) + 1;
  }

  const flaggedList = [];
  for (const d of finalMap.values()) {
    if (d.status === "NEEDS_VERIFY") continue;
    if (d.status === "UNCHANGED") summary.final.UNCHANGED++;
    else if (d.status === "REVIEW_FLAGGED") {
      summary.final.REVIEW_FLAGGED++;
      flaggedList.push(d);
    } else if (d.status === "AUTO_APPLY") summary.final.AUTO_APPLY++;
    if (isApplicableDecision(d) && !appliedSet.has(d.question_id)) summary.pendingApply++;
  }

  fs.writeFileSync(SUMMARY_JSON_PATH, JSON.stringify(summary, null, 2), "utf8");
  fs.writeFileSync(FLAGGED_JSON_PATH, JSON.stringify(flaggedList, null, 2), "utf8");
  return { summary, flaggedCount: flaggedList.length };
}

// ============================================================================
// 공통 준비 (분류 인덱스 + 전체 문항)
// ============================================================================
async function loadIndexAndQuestions() {
  const colSet = await detectQuestionDbColumns();
  console.log("📥 마스터 분류 트리 및 question_db 전체 문항 로드 중...");
  const { rawCats, rawItems, rawThks } = await loadMasterTaxonomyData();
  const allQuestions = await fetchQuestionDbShards(SCAN_QUESTION_COLS, colSet);
  const taxIndex = buildTaxonomyIndex(rawCats, rawItems, rawThks);
  console.log(
    `✅ 분류 체계: 카테고리 ${taxIndex.catByUpper.size}개 | 말단 코드 ${taxIndex.assignableLeafByUpper.size}개 | 중단원 ${taxIndex.macroUnits.length}개 | 문항 ${allQuestions.length.toLocaleString()}개`
  );
  return { colSet, taxIndex, allQuestions };
}

const LOGICA_SERIES_BOOK_RE = /(?:초등|중등|고등)\s*로지카/i;
const DERIVATIVE_OR_EXTRA_BOOK_RE = /(?:추가\s*문제|추가\s*문항|_추가|추가_|추가|쌍둥이|TWIN|유사|SIMILAR)/i;
const NON_MAIN_BOOK_KEYWORDS_RE =
  /(?:추가\s*문제|추가\s*문항|_추가|추가_|추가|쌍둥이|TWIN|유사|SIMILAR|워크북|WORKBOOK|부교재|연산|주간\s*테스트|중간\s*테스트|분기\s*테스트|단원\s*테스트|단원\s*평가|입학\s*테스트|진단\s*평가|테스트|평가|보충|클리닉|프린트|모의고사|기출)/i;

function isLogicaMainOrWorkbookQuestion(q) {
  if (!q) return false;
  const deriv = String(q.derivation_type || q.problem_type || "").trim().toUpperCase();
  if (deriv === "TWIN" || deriv === "쌍둥이" || deriv === "SIMILAR" || deriv === "유사") return false;
  const qNum = String(q.question_number || "").trim();
  if (/-[TS]\d+$/i.test(qNum)) return false;

  const bName = String(bookNameOf(q) || "").normalize("NFC").trim();
  if (!bName || !LOGICA_SERIES_BOOK_RE.test(bName)) return false;
  const isWorkbook = /(?:워크북|WORKBOOK)/i.test(bName) && !DERIVATIVE_OR_EXTRA_BOOK_RE.test(bName);
  const isMain = !NON_MAIN_BOOK_KEYWORDS_RE.test(bName);
  return isWorkbook || isMain;
}

function passesScopeFilter(q) {
  if (isHiddenRow(q)) return false;
  if (!INCLUDE_CONFIDENTIAL && isConfidentialQuestionObj(q)) return false;
  if (SKIP_MAIN_WB && isLogicaMainOrWorkbookQuestion(q)) return false;
  if (BOOK_FILTER) {
    const bText = `${q.book_name || ""} ${q.source_book_name || ""} ${q.pdf_source || ""}`;
    if (!bText.toLowerCase().includes(BOOK_FILTER.toLowerCase())) return false;
  }
  if (GRADE_FILTER_RAW !== "ALL") {
    const gradeSet = new Set(GRADE_FILTER_RAW.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean));
    if (!gradeSet.has(inferQuestionGradeBucket(q))) return false;
  }
  return true;
}

function groupIntoBookBatches(targets, imgMax, textMax) {
  const groupedByBook = new Map();
  for (const q of targets) {
    const b = bookNameOf(q) || "(기타)";
    if (!groupedByBook.has(b)) groupedByBook.set(b, []);
    groupedByBook.get(b).push(q);
  }
  const batches = [];
  for (const [book, list] of groupedByBook.entries()) {
    let cur = [];
    let curImgs = 0;
    for (const q of sortBookQuestions(list)) {
      const hasImg = Boolean(getEffectiveImg1(q));
      if (cur.length > 0 && (cur.length >= textMax || ((curImgs > 0 || hasImg) && cur.length >= imgMax))) {
        batches.push({ book, items: cur });
        cur = [];
        curImgs = 0;
      }
      cur.push(q);
      if (hasImg) curImgs++;
    }
    if (cur.length > 0) batches.push({ book, items: cur });
  }
  return batches;
}

async function runWorkerPool(items, concurrency, handler) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      await handler(items[idx], idx);
    }
  });
  await Promise.all(workers);
}

function buildPatchFields(q, leaf, raw, taxIndex) {
  const existingThk = resolveThkCode(q.thk_taxonomy_id, taxIndex);
  const misplacedThk = resolveThkCode(q.taxonomy_id, taxIndex);
  const aiThk = raw ? resolveThkCode(raw.thk_taxonomy_id, taxIndex) : null;
  const chosenThk = existingThk || misplacedThk || aiThk;

  const subLeaf = raw?.sub_taxonomy_id ? resolveLeafCodeStrict(raw.sub_taxonomy_id, taxIndex) : null;
  const validSub = subLeaf && leaf && subLeaf.code !== leaf.code ? subLeaf : null;

  return {
    new_taxonomy_id: leaf ? leaf.code : null,
    new_item_id: leaf && leaf.inMasterItem ? leaf.code : null,
    new_taxonomy_name: leaf ? leaf.fullPath : null,
    new_leaf_label: leaf ? leaf.leafName : null,
    is_depth6_leaf: leaf ? leaf.isDepth6Leaf : null,
    new_sub_taxonomy_id: validSub ? validSub.code : q.sub_taxonomy_id || null,
    new_sub_taxonomy_name: validSub ? validSub.fullPath : q.sub_taxonomy_name || null,
    new_thk_taxonomy_id: chosenThk ? chosenThk.category_id : q.thk_taxonomy_id || null,
    new_thk_taxonomy_name: chosenThk ? chosenThk.fullPath : q.thk_taxonomy_name || null,
    target_grade_code: leaf ? extractGradeCodeFromCode(leaf.code) || q.target_grade_code || null : q.target_grade_code || null,
  };
}

// ============================================================================
// [1] BACKUP
// ============================================================================
async function runStageBackup() {
  const t0 = Date.now();
  console.log("📦 [BACKUP] question_db 전체 분류 스냅샷 백업을 시작합니다...");
  const colSet = await detectQuestionDbColumns();
  const backupCols = [
    "question_id",
    "item_id",
    "taxonomy_id",
    "taxonomy_name",
    "sub_taxonomy_id",
    "sub_taxonomy_name",
    "thk_taxonomy_id",
    "thk_taxonomy_name",
    "target_grade_code",
    "book_name",
    "source_book_name",
  ];
  const rows = await fetchQuestionDbShards(backupCols, colSet);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const stampedPath = path.join(BACKUP_DIR, `taxonomy_backup_${stamp}.json`);
  const jsonStr = JSON.stringify({
    createdAt: new Date().toISOString(),
    totalRows: rows.length,
    columnsBackedUp: backupCols.filter((c) => colSet.has(c)),
    rows,
  });
  fs.writeFileSync(stampedPath, jsonStr, "utf8");
  fs.writeFileSync(LATEST_BACKUP_PATH, jsonStr, "utf8");

  console.log(`✅ 백업 완료 (${rows.length.toLocaleString()}문항, ${((Date.now() - t0) / 1000).toFixed(1)}초)`);
  console.log(`   - ${stampedPath}`);
}

// ============================================================================
// [2] SCAN — 1차 경량 모델 판정
// ============================================================================
async function runStageScan() {
  const tStart = Date.now();
  console.log(`🔍 [SCAN] 1차 판정 시작 (모델: ${SCAN_MODEL}, 학년: ${GRADE_FILTER_RAW}, 병렬: ${SCAN_CONCURRENCY})`);

  if (!fs.existsSync(LATEST_BACKUP_PATH)) {
    console.log("ℹ️ 백업이 없어 먼저 자동 백업합니다...");
    await runStageBackup();
  }

  const ctx = await loadIndexAndQuestions();
  const { taxIndex, allQuestions } = ctx;
  const allById = new Map(allQuestions.map((q) => [String(q.question_id), q]));
  const scanMap = loadScanMap();
  const verifyMapForScan = readJsonlMap(VERIFY_JSONL_PATH);

  let targets = allQuestions.filter((q) => {
    if (!passesScopeFilter(q)) return false;
    const prev = scanMap.get(String(q.question_id));
    if (!prev) return true;
    // --rescan-unresolved: 1차에서 코드를 못 정한 문항(아직 2차 검증 전)을 1차로 다시 판정
    return RESCAN_UNRESOLVED && !prev.new_taxonomy_id && !verifyMapForScan.has(String(q.question_id));
  });
  if (LIMIT_COUNT > 0) targets = targets.slice(0, LIMIT_COUNT);

  console.log(`🎯 1차 판정 대상: ${targets.length.toLocaleString()}문항 (이미 판정된 ${scanMap.size.toLocaleString()}문항은 건너뜀)`);

  if (targets.length > 0) {
    await hydrateImagesForTargets(targets, allById);
    const contextByQid = buildCleanTextContextMap(targets, allQuestions);
    const batches = groupIntoBookBatches(targets, 10, 24);
    console.log(`⚡ ${batches.length.toLocaleString()}개 배치 실행...`);

    let done = 0;
    let unchanged = 0;
    let needVerify = 0;
    let itemSync = 0;
    let failed = 0;

    await runWorkerPool(batches, SCAN_CONCURRENCY, async (batchObj, idx) => {
      const bStart = Date.now();
      try {
        const resolvedMap = await classifyQuestionBatch(batchObj.items, taxIndex, contextByQid, SCAN_MODEL);
        const lines = [];
        for (const q of batchObj.items) {
          const entry = resolvedMap.get(q.question_id) || { leaf: null, raw: null, issue: "NO_RESULT" };
          const leaf = entry.leaf;
          const oldTax = sanitizeCode(q.taxonomy_id);
          const oldItem = sanitizeCode(q.item_id);

          let status = "NEEDS_VERIFY";
          let changeReason = leaf ? "CHANGED" : `UNRESOLVED_${entry.issue || "UNKNOWN"}`;
          if (leaf && oldTax === leaf.code.toUpperCase()) {
            if (!leaf.inMasterItem || oldItem === oldTax) {
              status = "UNCHANGED";
              changeReason = "EXACT_MATCH";
            } else {
              status = "AUTO_APPLY";
              changeReason = "ITEM_SYNC_ONLY";
            }
          }

          lines.push(
            JSON.stringify({
              question_id: q.question_id,
              pass: "first",
              model: SCAN_MODEL,
              book_name: bookNameOf(q) || null,
              page: parsePageNum(q) === 99999 ? null : parsePageNum(q),
              question_number: `${q.question_number || ""}${q.sub_num ? `(${q.sub_num})` : ""}`,
              old_taxonomy_id: q.taxonomy_id || null,
              old_item_id: q.item_id || null,
              ...buildPatchFields(q, leaf, entry.raw, taxIndex),
              raw_first_pass_code: entry.raw?.taxonomy_id || null,
              status,
              change_reason: changeReason,
              question_preview: truncate(q.question, 100),
              scanned_at: new Date().toISOString(),
            })
          );
          done++;
          if (status === "UNCHANGED") unchanged++;
          else if (status === "AUTO_APPLY") itemSync++;
          else needVerify++;
        }
        fs.appendFileSync(SCAN_JSONL_PATH, lines.join("\n") + "\n", "utf8");

        if ((idx + 1) % 5 === 0 || idx + 1 === batches.length) {
          console.log(
            `  ✅ [${idx + 1}/${batches.length}] "${truncate(batchObj.book, 24)}" (${((Date.now() - bStart) / 1000).toFixed(1)}s) | ${done}/${targets.length} (일치:${unchanged}, item동기화:${itemSync}, 검증대기:${needVerify}, 실패:${failed}) | ${((Date.now() - tStart) / 60000).toFixed(1)}분${tokenPerQuestionText(done)}`
          );
        }
      } catch (err) {
        failed += batchObj.items.length;
        console.error(`  ❌ [배치 ${idx + 1}] "${batchObj.book}" 오류:`, err.message || err);
      }
    });

    console.log(`\n🎉 1차 판정 완료 (${((Date.now() - tStart) / 60000).toFixed(1)}분)`);
    printTokenStats();
  }

  if (NO_AUTO_VERIFY) {
    writeSummaryAndFlaggedFiles();
    console.log("ℹ️ --no-verify: 2차 검증은 --stage verify 로 따로 실행하세요.");
    return;
  }

  console.log("\n➡️ 같은 범위의 2차 검증을 이어서 실행합니다...");
  await runStageVerify(ctx);
}

// ============================================================================
// [3] VERIFY — 2차 검증 모델 최종 결정
// ============================================================================
async function runStageVerify(preloaded = null) {
  const tStart = Date.now();
  console.log(`🧪 [VERIFY] 2차 검증 시작 (모델: ${VERIFY_MODEL}, 학년: ${GRADE_FILTER_RAW}, 병렬: ${VERIFY_CONCURRENCY})`);

  const ctx = preloaded || (await loadIndexAndQuestions());
  const { taxIndex, allQuestions } = ctx;
  const allById = new Map(allQuestions.map((q) => [String(q.question_id), q]));
  const scanMap = loadScanMap();
  const verifyMap = readJsonlMap(VERIFY_JSONL_PATH);

  let targets = [];
  for (const d of scanMap.values()) {
    if (d.status !== "NEEDS_VERIFY" || verifyMap.has(d.question_id)) continue;
    const q = allById.get(String(d.question_id));
    if (!q || !passesScopeFilter(q)) continue;
    targets.push(q);
  }
  // --direct: 1차 판정을 아직 안 한 문항도 검증 모델이 기존 코드(후보 A)만 보고 바로 판정
  const pendingFromScan = targets.length;
  if (DIRECT_VERIFY) {
    for (const q of allQuestions) {
      const id = String(q.question_id);
      if (scanMap.has(id) || verifyMap.has(id) || !passesScopeFilter(q)) continue;
      targets.push(q);
    }
  }
  if (LIMIT_COUNT > 0) targets = targets.slice(0, LIMIT_COUNT);

  console.log(
    `🎯 2차 검증 대상: ${targets.length.toLocaleString()}문항 (1차 판정 후 대기 ${pendingFromScan.toLocaleString()}${DIRECT_VERIFY ? " + 1차 없이 바로 검증" : ""})`
  );
  if (targets.length === 0) {
    const { summary } = writeSummaryAndFlaggedFiles();
    console.log(`✨ 검증할 문항이 없습니다. (전체 검증 대기 잔여: ${summary.pendingVerify.toLocaleString()})`);
    return;
  }

  await hydrateImagesForTargets(targets, allById);
  const contextByQid = buildCleanTextContextMap(targets, allQuestions);

  // 문항별 후보 A(기존)·B(1차) 및 이들이 속한 중단원
  const candidatesByQid = new Map();
  const unitKeysByQid = new Map();
  const bookReclassifyMap = new Map();
  const adjudicationByBook = new Map();
  let initialFullReclassifyCount = 0;

  const pushBookReclassify = (book, q) => {
    const key = book || "(기타)";
    if (!bookReclassifyMap.has(key)) bookReclassifyMap.set(key, []);
    bookReclassifyMap.get(key).push(q);
  };

  for (const q of targets) {
    const book = bookNameOf(q) || "(기타)";
    const d = scanMap.get(String(q.question_id));
    const a = describeCodeForPrompt(q.taxonomy_id, taxIndex);
    const bLeaf = d?.new_taxonomy_id ? resolveLeafCodeStrict(d.new_taxonomy_id, taxIndex) : null;
    const b = bLeaf ? { code: bLeaf.code, label: bLeaf.fullPath, kind: "말단" } : null;
    candidatesByQid.set(q.question_id, { a, b, liteCode: bLeaf ? bLeaf.code : null });

    const uks = new Set();
    for (const code of [q.taxonomy_id, bLeaf?.code]) {
      const cUpper = resolveCategoryUpperForCode(code, taxIndex);
      const uk = cUpper ? taxIndex.macroKeyByCatUpper.get(cUpper) : null;
      if (uk) uks.add(uk);
    }
    if (uks.size === 0) {
      pushBookReclassify(book, q);
      initialFullReclassifyCount++;
    } else {
      unitKeysByQid.set(q.question_id, Array.from(uks));
      if (!adjudicationByBook.has(book)) adjudicationByBook.set(book, []);
      adjudicationByBook.get(book).push(q);
    }
  }

  let done = 0;
  let failed = 0;
  let pendingReclassifyCount = initialFullReclassifyCount;
  const counts = {};

  const writeVerdict = (q, finalLeaf, rawCode, mode) => {
    const d = scanMap.get(String(q.question_id));
    const c = candidatesByQid.get(q.question_id) || {};
    const { status, reason } = finalizeVerdict(q, finalLeaf, q.taxonomy_id, c.liteCode);
    const finalReason = mode === "FULL" && !reason.startsWith("KEEP") ? `${reason}_FULL_RECLASSIFY` : reason;
    counts[finalReason] = (counts[finalReason] || 0) + 1;
    return JSON.stringify({
      question_id: q.question_id,
      pass: "verify",
      model: VERIFY_MODEL,
      book_name: bookNameOf(q) || null,
      page: parsePageNum(q) === 99999 ? null : parsePageNum(q),
      question_number: `${q.question_number || ""}${q.sub_num ? `(${q.sub_num})` : ""}`,
      old_taxonomy_id: q.taxonomy_id || null,
      old_item_id: q.item_id || null,
      first_pass_taxonomy_id: c.liteCode || null,
      verifier_raw_code: rawCode || null,
      ...buildPatchFields(q, finalLeaf, d ? { thk_taxonomy_id: d.new_thk_taxonomy_id, sub_taxonomy_id: d.new_sub_taxonomy_id } : null, taxIndex),
      status,
      change_reason: finalReason,
      question_preview: truncate(q.question, 100),
      verified_at: new Date().toISOString(),
    });
  };

  // 교재 단위로 후보 판정이 끝나는 즉시 해당 교재의 단원 재분류(NONE)도 바로 실행해 저장 (중단 시 증발·재실행 방지)
  const flushBookReclassify = async (book) => {
    const list = bookReclassifyMap.get(book);
    if (!list || list.length === 0) return;
    bookReclassifyMap.delete(book);
    const fullBatches = groupIntoBookBatches(list, 10, 24);
    for (const batchObj of fullBatches) {
      try {
        const resolvedMap = await classifyQuestionBatch(batchObj.items, taxIndex, contextByQid, VERIFY_MODEL);
        const fLines = [];
        for (const q of batchObj.items) {
          const entry = resolvedMap.get(q.question_id) || {};
          fLines.push(writeVerdict(q, entry.leaf || null, entry.raw?.taxonomy_id, "FULL"));
          done++;
          pendingReclassifyCount = Math.max(0, pendingReclassifyCount - 1);
        }
        if (fLines.length > 0) fs.appendFileSync(VERIFY_JSONL_PATH, fLines.join("\n") + "\n", "utf8");
      } catch (err) {
        failed += batchObj.items.length;
        pendingReclassifyCount = Math.max(0, pendingReclassifyCount - batchObj.items.length);
        console.error(`  ❌ [재분류] "${batchObj.book}" 오류:`, err.message || err);
      }
    }
  };

  // (1) 후보 A·B 판정 (교재 내에서 같은 단원끼리 먼저 모아서 배치당 단원 목록 중복 전송 최소화)
  const adjBatches = [];
  const remainingSubBatchesByBook = new Map();
  for (const [book, list] of adjudicationByBook.entries()) {
    const pageSorted = sortBookQuestions(list);
    const unitSorted = [...pageSorted].sort((a, b) => {
      const ka = (unitKeysByQid.get(a.question_id) || []).join("|");
      const kb = (unitKeysByQid.get(b.question_id) || []).join("|");
      return ka.localeCompare(kb);
    });
    const sbs = splitIntoSubBatches(unitSorted, unitKeysByQid, taxIndex, 8, 16);
    remainingSubBatchesByBook.set(book, sbs.length);
    for (const sb of sbs) {
      adjBatches.push({ book, ...sb });
    }
  }
  console.log(`⚡ 후보 판정 ${adjBatches.length.toLocaleString()}개 배치 / 초기 단원 재분류 ${initialFullReclassifyCount.toLocaleString()}문항`);

  let completedBatches = 0;
  await runWorkerPool(adjBatches, VERIFY_CONCURRENCY, async (sb) => {
    const bStart = Date.now();
    try {
      const out = await runVerifyAdjudication(sb.qs, sb.unitKeys, candidatesByQid, taxIndex, contextByQid, VERIFY_MODEL);
      const lines = [];
      for (const q of sb.qs) {
        const r = out.get(q.question_id);
        const rawCode = r?.taxonomy_id;
        const leaf = resolveLeafCodeStrict(rawCode, taxIndex);
        if (!leaf) {
          // 목록 안에 맞는 단원이 없다고 답했거나 잘못된 코드 → 해당 교재 끝나는 즉시 처음부터 재분류
          pushBookReclassify(sb.book, q);
          pendingReclassifyCount++;
          continue;
        }
        lines.push(writeVerdict(q, leaf, rawCode, "ADJ"));
        done++;
      }
      if (lines.length > 0) fs.appendFileSync(VERIFY_JSONL_PATH, lines.join("\n") + "\n", "utf8");
    } catch (err) {
      failed += sb.qs.length;
      console.error(`  ❌ [검증 배치] "${sb.book}" 오류:`, err.message || err);
    } finally {
      const rem = (remainingSubBatchesByBook.get(sb.book) || 1) - 1;
      remainingSubBatchesByBook.set(sb.book, rem);
      if (rem <= 0) {
        await flushBookReclassify(sb.book);
      }
      completedBatches++;
      if (completedBatches % 5 === 0 || completedBatches === adjBatches.length) {
        const accounted = done + pendingReclassifyCount;
        const pendingNote = pendingReclassifyCount > 0 ? ` (재분류대기 ${pendingReclassifyCount})` : "";
        console.log(
          `  ✅ [${completedBatches}/${adjBatches.length}] "${truncate(sb.book, 24)}" (${((Date.now() - bStart) / 1000).toFixed(1)}s) | 확정 ${done}${pendingNote} | ${((Date.now() - tStart) / 60000).toFixed(1)}분${tokenPerQuestionText(accounted)}`
        );
      }
    }
  });

  // (2) 후보 판정 배치가 아예 없던 교재의 단원 재분류 처리
  const remainingBooks = Array.from(bookReclassifyMap.keys());
  if (remainingBooks.length > 0) {
    await runWorkerPool(remainingBooks, VERIFY_CONCURRENCY, async (book) => {
      await flushBookReclassify(book);
    });
  }

  const { summary, flaggedCount } = writeSummaryAndFlaggedFiles();
  console.log("\n=================================================================");
  console.log(`🎉 [VERIFY] 완료 (${((Date.now() - tStart) / 60000).toFixed(1)}분) — 확정 ${done.toLocaleString()} / 실패 ${failed}`);
  for (const [k, v] of Object.entries(counts)) console.log(`  • ${k}: ${v.toLocaleString()}건`);
  console.log(`- 반영 대기: ${summary.pendingApply.toLocaleString()}건 | 검수 분리: ${flaggedCount.toLocaleString()}건 (${FLAGGED_JSON_PATH})`);
  printTokenStats();
  console.log("=================================================================");
}

// ============================================================================
// [4] STATUS
// ============================================================================
function runStageStatus() {
  if (!fs.existsSync(SCAN_JSONL_PATH)) {
    console.log("ℹ️ 아직 1차 판정 기록이 없습니다. --stage scan 을 먼저 실행해 주세요.");
    return;
  }
  const { summary, flaggedCount } = writeSummaryAndFlaggedFiles();
  console.log("\n📊 [STATUS] taxonomy_id 재정립 현황");
  console.log("-----------------------------------------------------------------");
  console.log(`- 백업            : ${fs.existsSync(LATEST_BACKUP_PATH) ? "✅ " + LATEST_BACKUP_PATH : "⚠️ 없음"}`);
  console.log(`- 1차 판정        : ${summary.firstPass.total.toLocaleString()}문항`);
  console.log(`    · 기존과 일치 : ${summary.firstPass.UNCHANGED.toLocaleString()}`);
  console.log(`    · item_id 동기화만 필요 : ${summary.firstPass.ITEM_SYNC_ONLY.toLocaleString()}`);
  console.log(`    · 2차 검증 필요 : ${summary.firstPass.NEEDS_VERIFY.toLocaleString()} (남은 검증: ${summary.pendingVerify.toLocaleString()})`);
  console.log(`- 2차 검증 완료   : ${summary.verify.total.toLocaleString()}문항`);
  for (const [k, v] of Object.entries(summary.verify.byReason)) console.log(`    · ${k}: ${Number(v).toLocaleString()}`);
  console.log(`- 최종 결정       : 유지 ${summary.final.UNCHANGED.toLocaleString()} / 반영 ${summary.final.AUTO_APPLY.toLocaleString()} / 검수 ${flaggedCount.toLocaleString()}`);
  console.log(`- DB 반영 완료    : ${summary.appliedToDb.toLocaleString()} (반영 대기: ${summary.pendingApply.toLocaleString()})`);
  console.log("-----------------------------------------------------------------");
  console.log("  AGREE_FIRST_PASS = 1차·2차 일치 / VERIFIER_OWN = 2차가 다른 코드로 결정 / KEEP_EXISTING = 기존 코드가 맞음");
}

// ============================================================================
// [5] APPLY
// ============================================================================
/**
 * question_db.taxonomy_name / sub_taxonomy_name 은 varchar(100) 이며,
 * 기존 DB 99.9%(52,298건)가 전체 경로("초등학교 > …")가 아닌 말단 유형명만 저장합니다.
 */
function toDbLeafName(leafLabel, fullOrRawName, maxLen = 100) {
  let s = String(leafLabel || "").trim();
  if (!s) {
    const raw = String(fullOrRawName || "").trim();
    if (/^(?:초등|중학|고등)학교\s*>\s*/.test(raw)) {
      const parts = raw.split(/\s*>\s*/).filter(Boolean);
      s = parts[parts.length - 1] || raw;
    } else {
      s = raw;
    }
  }
  return s ? s.slice(0, maxLen) : null;
}

function clampDbStr(val, maxLen) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  return s ? s.slice(0, maxLen) : null;
}

async function applySingleDecisionToDb(d, colSet) {
  const cleanTaxName = toDbLeafName(d.new_leaf_label, d.new_taxonomy_name, 100);
  const cleanSubTaxName = toDbLeafName(null, d.new_sub_taxonomy_name, 100);
  const cleanThkName = clampDbStr(d.new_thk_taxonomy_name, 100);

  const qdbPatch = {
    taxonomy_id: clampDbStr(d.new_taxonomy_id, 50),
    taxonomy_name: cleanTaxName,
    updated_at: new Date().toISOString(),
  };
  if (colSet.has("item_id")) qdbPatch.item_id = clampDbStr(d.new_item_id, 50);
  if (colSet.has("sub_taxonomy_id") && d.new_sub_taxonomy_id) {
    qdbPatch.sub_taxonomy_id = clampDbStr(d.new_sub_taxonomy_id, 50);
    if (colSet.has("sub_taxonomy_name")) qdbPatch.sub_taxonomy_name = cleanSubTaxName;
  }
  if (colSet.has("thk_taxonomy_id") && d.new_thk_taxonomy_id) {
    qdbPatch.thk_taxonomy_id = clampDbStr(d.new_thk_taxonomy_id, 20);
    if (colSet.has("thk_taxonomy_name")) qdbPatch.thk_taxonomy_name = cleanThkName;
  }
  if (colSet.has("target_grade_code") && d.target_grade_code) {
    qdbPatch.target_grade_code = clampDbStr(d.target_grade_code, 10);
  }

  let qErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await supabase.from("question_db").update(qdbPatch).eq("question_id", d.question_id);
    qErr = res.error;
    if (!qErr) break;
    if (/too many clients|connection slots|53300|fetch failed/i.test(String(qErr.message || ""))) {
      await sleep(400 * attempt);
      continue;
    }
    break;
  }
  if (qErr && qdbPatch.item_id) {
    const retryPatch = { ...qdbPatch, item_id: null };
    qErr = (await supabase.from("question_db").update(retryPatch).eq("question_id", d.question_id)).error;
  }
  if (qErr) throw new Error(`question_db 반영 실패 (${d.question_id}): ${qErr.message}`);

  const tqPatch = { taxonomy_id: clampDbStr(d.new_taxonomy_id, 50), taxonomy_name: cleanTaxName };
  if (d.new_sub_taxonomy_id) {
    tqPatch.sub_taxonomy_id = clampDbStr(d.new_sub_taxonomy_id, 50);
    tqPatch.sub_taxonomy_name = cleanSubTaxName;
  }
  if (d.new_thk_taxonomy_id) {
    tqPatch.thk_taxonomy_id = clampDbStr(d.new_thk_taxonomy_id, 20);
    tqPatch.thk_taxonomy_name = cleanThkName;
  }
  const { error: tqErr } = await supabase.from("textbook_question").update(tqPatch).eq("question_id", d.question_id);
  if (tqErr) {
    await supabase
      .from("textbook_question")
      .update({ taxonomy_id: clampDbStr(d.new_taxonomy_id, 50) })
      .eq("question_id", d.question_id);
  }
}

async function runStageApply() {
  if (!fs.existsSync(SCAN_JSONL_PATH)) {
    console.error("❌ 판정 기록이 없습니다. --stage scan 을 먼저 실행해 주세요.");
    process.exit(1);
  }
  if (!fs.existsSync(LATEST_BACKUP_PATH)) {
    console.log("ℹ️ 반영 전 원본 백업을 먼저 생성합니다...");
    await runStageBackup();
  }

  const t0 = Date.now();
  const colSet = await detectQuestionDbColumns();
  const { finalMap } = buildFinalDecisionMap();
  const appliedSet = REAPPLY_ALL ? new Set() : loadAppliedSet();
  const gradeSet =
    GRADE_FILTER_RAW === "ALL" ? null : new Set(GRADE_FILTER_RAW.split(",").map((s) => s.trim().toUpperCase()));

  const queue = Array.from(finalMap.values()).filter((d) => {
    if (!isApplicableDecision(d) || appliedSet.has(d.question_id)) return false;
    if (SKIP_MAIN_WB && isLogicaMainOrWorkbookQuestion(d)) return false;
    if (BOOK_FILTER && !String(d.book_name || "").toLowerCase().includes(BOOK_FILTER.toLowerCase())) return false;
    if (gradeSet && !gradeSet.has(extractGradeCodeFromCode(d.new_taxonomy_id) || "OTHER")) return false;
    return true;
  });

  const modeLabel = ONLY_AGREED ? "1·2차 일치분만" : INCLUDE_FLAGGED ? "검수 분리 포함" : "표준";
  console.log(`🚀 [APPLY] ${queue.length.toLocaleString()}건 반영 (${modeLabel}, 병렬 ${APPLY_CONCURRENCY})`);
  if (queue.length === 0) {
    console.log("✨ 반영할 변경이 없습니다.");
    return;
  }

  let ok = 0;
  let fail = 0;
  await runWorkerPool(queue, APPLY_CONCURRENCY, async (d) => {
    try {
      await applySingleDecisionToDb(d, colSet);
      ok++;
      fs.appendFileSync(
        APPLIED_JSONL_PATH,
        JSON.stringify({ question_id: d.question_id, new_taxonomy_id: d.new_taxonomy_id, applied: true, ts: new Date().toISOString() }) + "\n",
        "utf8"
      );
      if (ok % 250 === 0 || ok + fail === queue.length) {
        console.log(`  ⚡ ${(ok + fail).toLocaleString()}/${queue.length.toLocaleString()} (성공 ${ok.toLocaleString()}, 실패 ${fail})`);
      }
    } catch (err) {
      fail++;
      console.error(`  ❌ ${d.question_id}:`, err.message || err);
    }
  });

  writeSummaryAndFlaggedFiles();
  console.log(`🎉 반영 완료 (성공 ${ok.toLocaleString()}, 실패 ${fail}, ${((Date.now() - t0) / 1000).toFixed(1)}초)`);
}

// ============================================================================
// ROLLBACK
// ============================================================================
async function runStageRollback() {
  const targetFile = getArgVal("--backup-file", LATEST_BACKUP_PATH);
  if (!fs.existsSync(targetFile)) {
    console.error(`❌ 백업 파일이 없습니다: ${targetFile}`);
    process.exit(1);
  }

  const t0 = Date.now();
  const colSet = await detectQuestionDbColumns();
  const backupJson = JSON.parse(fs.readFileSync(targetFile, "utf8"));
  const rows = Array.isArray(backupJson.rows) ? backupJson.rows : [];
  const appliedSet = loadAppliedSet();
  const targets = hasFlag("--all") || appliedSet.size === 0 ? rows : rows.filter((r) => appliedSet.has(String(r.question_id)));

  console.log(`⏪ [ROLLBACK] ${targets.length.toLocaleString()}문항을 ${backupJson.createdAt} 시점으로 복구합니다...`);

  let restored = 0;
  let failed = 0;
  await runWorkerPool(targets, APPLY_CONCURRENCY, async (r) => {
    try {
      const patch = { taxonomy_id: r.taxonomy_id ?? null, taxonomy_name: r.taxonomy_name ?? null };
      if (colSet.has("item_id")) patch.item_id = r.item_id ?? null;
      for (const k of ["sub_taxonomy_id", "sub_taxonomy_name", "thk_taxonomy_id", "thk_taxonomy_name", "target_grade_code"]) {
        if (colSet.has(k) && k in r) patch[k] = r[k] ?? null;
      }
      const { error: qErr } = await supabase.from("question_db").update(patch).eq("question_id", r.question_id);
      if (qErr) throw qErr;
      await supabase
        .from("textbook_question")
        .update({ taxonomy_id: r.taxonomy_id ?? null, taxonomy_name: r.taxonomy_name ?? null })
        .eq("question_id", r.question_id);
      restored++;
      if (restored % 250 === 0 || restored + failed === targets.length) {
        console.log(`  ⏪ ${(restored + failed).toLocaleString()}/${targets.length.toLocaleString()}`);
      }
    } catch (err) {
      failed++;
      console.error(`  ❌ ${r.question_id}:`, err.message || err);
    }
  });

  if (failed === 0 && fs.existsSync(APPLIED_JSONL_PATH)) {
    fs.renameSync(APPLIED_JSONL_PATH, `${APPLIED_JSONL_PATH}.rolledback.${Date.now()}`);
  }
  console.log(`✅ 롤백 완료 (복구 ${restored.toLocaleString()}, 실패 ${failed}, ${((Date.now() - t0) / 1000).toFixed(1)}초)`);
}

// ============================================================================
async function main() {
  if (STAGE === "backup") return runStageBackup();
  if (STAGE === "scan") return runStageScan();
  if (STAGE === "verify") return runStageVerify();
  if (STAGE === "status") return runStageStatus();
  if (STAGE === "apply") return runStageApply();
  if (STAGE === "rollback") return runStageRollback();
}

main().catch((err) => {
  console.error("❌ FATAL ERROR:", err);
  process.exit(1);
});
