# -*- coding: utf-8 -*-
"""정답지 대조 검증 Colab 노트북 생성기: 테스트를 통과한 answer_key_compare.py 원문을 그대로 셀에 넣습니다."""

import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE_SRC = open(os.path.join(HERE, "answer_key_compare.py"), encoding="utf-8").read()
OUT_PATH = os.path.join(HERE, "정답지_대조검증_V2.ipynb")

MD_INTRO = r"""# ✅ 로지카 공식 정답지 대조 검증 (V2.1)

AI가 풀어서 만든 정답을 **출판사 공식 정답지**와 대조하고, 틀린 문항의 해설·3단계 힌트를 **공식 정답을 기준으로 다시 만듭니다.**

### 파이프라인 순서 (개편 교재부터 적용)
1. `문제+해설_V2_개편튜터통합.ipynb` → `output_results_v2/*_Problems_V2.json`
2. **이 노트북** → 같은 파일에 대조 결과 기록 (원본은 `.bak` 백업)
3. `Taxo_Logica_V2_학년온톨로지.ipynb` → 분류
4. 어드민 `/book-upload` 업로드

### 준비물
- `math_project/answer_keys/` 폴더에 교재별 공식 정답지를 넣어 주세요.
  - **CSV/XLSX가 있으면 가장 정확합니다** (열: `page, question_number, sub_num, sub_sub_num, answer`).
  - 없으면 **정답지 PDF**를 넣으면 Gemini가 판독합니다. 판독 결과는 `*_AnswerKey.json`으로 저장되어 다시 돈을 쓰지 않습니다.
  - 파일 이름에 교재 이름이 들어가게 해 주세요. 예: `초등로지카 MAX 3-1 1단원_정답.pdf`

### 판정 결과
| 상태 | 뜻 | 처리 |
| :--- | :--- | :--- |
| `MATCH_EXACT` / `MATCH_EQUIVALENT` | AI 답 = 공식 답 | 해설·힌트 신뢰 (`solution_grounded=True`) |
| `MISMATCH` | AI 답 ≠ 공식 답 | 정답은 공식 답으로 교체, **해설·힌트 재생성** |
| `NEEDS_HUMAN` | 서술형·식 형태 차이·순서 차이 | 검수 CSV로 사람 확인 |
| `NO_OFFICIAL` | 정답지에서 문항을 못 찾음 | 검수 CSV로 사람 확인 |
| `HUMAN_RESOLVED` | 검수자가 확정 | 다시 돌려도 건드리지 않음 |

> 원칙: **애매하면 일치로 보내지 않고 사람에게 보냅니다.**"""

CELL_SETUP = r"""!pip install -q -U pymupdf google-genai json-repair openpyxl
from google.colab import drive
import os
if not os.path.ismount('/content/drive'):
    drive.mount('/content/drive')"""

CELL_CONFIG = r"""# =========================================================
# 공통 설정 · Gemini 클라이언트
# =========================================================
import os, re, json, glob, shutil, getpass, time, csv
import fitz  # PyMuPDF
from google import genai
from google.genai import types
from json_repair import repair_json

BASE_PATH = "/content/drive/MyDrive/math_project"
V2_DIR = os.path.join(BASE_PATH, "output_results_v2")
INPUT_PDF_DIR = os.path.join(BASE_PATH, "input_pdfs")
ANSWER_KEY_DIR = os.path.join(BASE_PATH, "answer_keys")
REVIEW_DIR = os.path.join(BASE_PATH, "answer_review")
for d in (V2_DIR, ANSWER_KEY_DIR, REVIEW_DIR):
    os.makedirs(d, exist_ok=True)

MODEL = "gemini-3.8-flash"


def load_api_key() -> str:
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if key:
        return key
    try:
        from google.colab import userdata  # type: ignore
        key = (userdata.get("GEMINI_API_KEY") or "").strip()
        if key:
            return key
    except Exception:
        pass
    key = getpass.getpass("🔑 GEMINI_API_KEY를 입력하세요 (화면에 표시되지 않음): ").strip()
    if not key:
        raise RuntimeError("GEMINI_API_KEY가 설정되지 않았습니다.")
    return key


client = genai.Client(api_key=load_api_key())


def json_config(schema, max_tokens=16384):
    kwargs = {"response_mime_type": "application/json", "response_schema": schema, "max_output_tokens": max_tokens}
    try:
        kwargs["thinking_config"] = types.ThinkingConfig(thinking_level="low")
    except Exception:
        pass
    return types.GenerateContentConfig(**kwargs)


def call_gemini(contents, schema, max_tokens=16384, retries=4):
    delay = 4
    for attempt in range(retries):
        try:
            res = client.models.generate_content(model=MODEL, contents=contents, config=json_config(schema, max_tokens))
            return repair_json(res.text or "{}", return_objects=True)
        except Exception as e:
            if attempt == retries - 1:
                print(f"    ❌ API 최종 실패: {e}")
                return None
            print(f"    ⚠️ 재시도 {attempt + 1}/{retries}: {str(e)[:80]}")
            time.sleep(delay)
            delay *= 2


def page_image_part(pdf_path, page_number, dpi=200):
    with fitz.open(pdf_path) as doc:
        if page_number < 1 or page_number > doc.page_count:
            return None
        pix = doc[page_number - 1].get_pixmap(matrix=fitz.Matrix(dpi / 72.0, dpi / 72.0))
        return types.Part.from_bytes(data=pix.tobytes("jpeg"), mime_type="image/jpeg")


print("✅ 설정 완료")"""

CELL_LOAD_KEY = r"""# =========================================================
# 1. 공식 정답지 불러오기 (CSV/XLSX 우선, 없으면 PDF 판독 → *_AnswerKey.json 캐시)
# =========================================================

ANSWER_KEY_PROMPT = r'''당신은 수학 교재의 '정답과 풀이' 책자 판독기입니다. 제공된 이미지는 정답 책자의 한 페이지입니다.
이 페이지에 있는 모든 문항의 **최종 정답만** 추출하십시오. 풀이·해설 문장은 절대 넣지 마십시오.

[필드 규칙]
- page: 해당 문항이 실린 **본책(문제책) 쪽수**. 보통 '12쪽', 'p.12', '본책 12~13쪽' 같은 머리말로 표시됩니다.
  머리말이 범위(12~13쪽)라 문항별 쪽을 알 수 없으면 범위의 첫 쪽을 쓰고 page_uncertain을 true로 하십시오.
  이 페이지에 머리말이 없으면 '직전 쪽수'를 그대로 이어 쓰십시오.
- question_number: 본책과 같은 표기 (1, 2, 3 ... / '확인 3'은 '확인3' / 개념 확인·QUIZ는 'Q')
- sub_num, sub_sub_num: (1)은 sub_num=1, (1)의 ①은 sub_sub_num=1. 소문항이 없으면 0.
  한 줄에 '(1) 12 (2) 15'처럼 있으면 소문항별로 각각 분리하십시오.
- answer: 최종 정답. 수식은 $ LaTeX, 분수는 \frac{}{}, 객관식은 ①~⑤ 원문자 그대로.
- is_descriptive: '풀이 참조', 서술형 예시 답안, 그림·작도 답이면 true (answer에는 '풀이 참조' 등 원문 그대로).'''

ANSWER_KEY_SCHEMA = types.Schema(
    type=types.Type.OBJECT,
    properties={
        "answers": types.Schema(
            type=types.Type.ARRAY,
            items=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "page": types.Schema(type=types.Type.STRING),
                    "page_uncertain": types.Schema(type=types.Type.BOOLEAN),
                    "question_number": types.Schema(type=types.Type.STRING),
                    "sub_num": types.Schema(type=types.Type.INTEGER),
                    "sub_sub_num": types.Schema(type=types.Type.INTEGER),
                    "answer": types.Schema(type=types.Type.STRING),
                    "is_descriptive": types.Schema(type=types.Type.BOOLEAN),
                },
                required=["page", "question_number", "answer"],
            ),
        )
    },
    required=["answers"],
)


def load_tabular_answer_key(path):
    rows = []
    if path.lower().endswith((".xlsx", ".xls")):
        import openpyxl
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        ws = wb.active
        it = ws.iter_rows(values_only=True)
        header = [str(h or "").strip() for h in next(it)]
        for r in it:
            rows.append({header[i]: ("" if v is None else str(v)) for i, v in enumerate(r) if i < len(header)})
    else:
        with open(path, encoding="utf-8-sig") as f:
            rows = list(csv.DictReader(f))
    return rows


def extract_answer_key_from_pdf(pdf_path):
    cache_path = os.path.splitext(pdf_path)[0] + "_AnswerKey.json"
    if os.path.exists(cache_path):
        print(f"♻️ 캐시 사용: {os.path.basename(cache_path)}")
        with open(cache_path, encoding="utf-8") as f:
            return json.load(f)

    rows, last_page = [], ""
    with fitz.open(pdf_path) as doc:
        total = doc.page_count
    for p in range(1, total + 1):
        part = page_image_part(pdf_path, p)
        hint = f"\n\n[직전 쪽수] {last_page or '없음'}"
        out = call_gemini([ANSWER_KEY_PROMPT + hint, part], ANSWER_KEY_SCHEMA)
        page_rows = (out or {}).get("answers", []) if isinstance(out, dict) else []
        for r in page_rows:
            r["answer_key_pdf_page"] = p
            if r.get("page"):
                last_page = r["page"]
        rows.extend(page_rows)
        print(f"  📄 정답지 {p}/{total}쪽: {len(page_rows)}개 정답 판독")

    with open(cache_path, "w", encoding="utf-8") as f:
        json.dump(rows, f, ensure_ascii=False, indent=2)
    print(f"💾 정답지 판독 결과 저장: {os.path.basename(cache_path)} (총 {len(rows)}개)")
    return rows


def load_answer_key(book_keyword):
    candidates = [
        p for p in glob.glob(os.path.join(ANSWER_KEY_DIR, "*"))
        if book_keyword in os.path.basename(p) and not p.endswith("_AnswerKey.json")
    ]
    tabular = [p for p in candidates if p.lower().endswith((".csv", ".xlsx", ".xls"))]
    pdfs = [p for p in candidates if p.lower().endswith(".pdf")]
    if tabular:
        print(f"📊 표 형식 정답지 사용: {os.path.basename(tabular[0])}")
        return load_tabular_answer_key(tabular[0])
    if pdfs:
        print(f"🖼️ PDF 정답지 판독: {os.path.basename(pdfs[0])}")
        return extract_answer_key_from_pdf(pdfs[0])
    print(f"❌ '{book_keyword}'가 들어간 정답지 파일이 {ANSWER_KEY_DIR}에 없습니다.")
    return []


print("✅ 정답지 로더 준비 완료")"""

CELL_APPLY = r"""# =========================================================
# 2. V2 문항 JSON에 대조 결과 반영 (원본은 .bak으로 백업)
# =========================================================

def strip_book_name(v2_filename):
    return re.sub(r"_Problems_V2\.json$", "", v2_filename)


def verify_one_file(v2_path):
    fname = os.path.basename(v2_path)
    book = strip_book_name(fname)
    print(f"\n▶️ [{book}]")
    official_rows = load_answer_key(book)
    if not official_rows:
        return None

    key_map = build_key_map(official_rows)
    uncertain = sum(1 for r in official_rows if r.get("page_uncertain"))
    if uncertain:
        print(f"  ⚠️ 정답지에서 쪽수가 불확실한 항목 {uncertain}개 → 매칭이 안 되면 NO_OFFICIAL로 검수 CSV에 올라갑니다.")

    with open(v2_path, encoding="utf-8") as f:
        items = json.load(f)

    bak = v2_path + ".bak"
    if not os.path.exists(bak):
        shutil.copy2(v2_path, bak)

    stats = apply_official_answers(items, key_map)

    with open(v2_path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(items, f, ensure_ascii=False, indent=2)
    os.replace(v2_path + ".tmp", v2_path)

    total = len(items)
    trusted = stats[MATCH_EXACT] + stats[MATCH_EQUIVALENT]
    print(f"  ✅ 총 {total}문항 | 일치 {trusted} ({trusted * 100 // max(total, 1)}%) | 불일치 {stats[MISMATCH]} | "
          f"사람확인 {stats[NEEDS_HUMAN]} | 정답지없음 {stats[NO_OFFICIAL]} | 확정유지 {stats['SKIPPED_HUMAN']}")
    if stats[MISMATCH]:
        print(f"  ❗ AI 오답률 {stats[MISMATCH] * 100 / max(total, 1):.1f}% → 아래 3번 셀에서 해설·힌트를 재생성하세요.")
    return stats


v2_files = sorted(glob.glob(os.path.join(V2_DIR, "*_Problems_V2.json")))
print("📂 대조 대상 V2 파일:")
for p in v2_files:
    print("  -", os.path.basename(p))
kw = input("🎯 처리할 파일명 일부 (전체는 Enter): ").strip()
for p in v2_files:
    if not kw or kw in os.path.basename(p):
        verify_one_file(p)"""

CELL_REGEN = r"""# =========================================================
# 3. 불일치 문항 해설·3단계 힌트 재생성 (공식 정답을 '정답'으로 주고 작성)
#    대상: MISMATCH 이면서 아직 재생성 안 된 문항 + 검수자가 정답을 바꾼 HUMAN_RESOLVED 문항
# =========================================================

REGEN_SCHEMA = types.Schema(
    type=types.Type.OBJECT,
    properties={
        "step_1_concept": types.Schema(type=types.Type.STRING),
        "step_2_approach": types.Schema(type=types.Type.STRING),
        "step_3_process": types.Schema(type=types.Type.STRING),
        "step_4_conclusion": types.Schema(type=types.Type.STRING),
        "final_answer_echo": types.Schema(type=types.Type.STRING),
        "hint_1_nudge": types.Schema(type=types.Type.STRING),
        "hint_2_strategy": types.Schema(type=types.Type.STRING),
        "hint_3_scaffold": types.Schema(type=types.Type.STRING),
        "seed_misconceptions": types.Schema(
            type=types.Type.ARRAY,
            items=types.Schema(
                type=types.Type.OBJECT,
                properties={
                    "wrong_answer": types.Schema(type=types.Type.STRING),
                    "error_category": types.Schema(
                        type=types.Type.STRING,
                        enum=["CONCEPT_DEFICIT", "VISUAL_MISREAD", "CALCULATION_SLIP", "CONDITION_MISSED"],
                    ),
                    "cause": types.Schema(type=types.Type.STRING),
                    "nudge": types.Schema(type=types.Type.STRING),
                },
                required=["wrong_answer", "error_category", "cause", "nudge"],
            ),
        ),
    },
    required=["step_1_concept", "step_2_approach", "step_3_process", "step_4_conclusion",
              "final_answer_echo", "hint_1_nudge", "hint_2_strategy", "hint_3_scaffold", "seed_misconceptions"],
)


def needs_regen(it):
    st = it.get("answer_verification_status")
    if it.get("solution_grounded"):
        return False
    return st == MISMATCH or st == HUMAN_RESOLVED


def regen_prompt(it):
    grade = it.get("target_grade_code") or "교재 학년"
    return f'''당신은 로지카 수학 교재 해설 작성자입니다. 아래 문항의 **정답은 출판사 공식 정답으로 이미 확정**되어 있습니다.
절대 다른 답을 내지 말고, 이 정답에 도달하는 해설과 학생용 3단계 힌트를 작성하십시오.

[문항]
{it.get("question", "")}

[그림 정보]
{it.get("visual_desc") or "(없음 · 첨부 이미지 참고)"}

[확정 정답]
{it.get("answer", "")}

[작성 규칙]
1. step_1~4: 각 1~3문장. 수식은 $ LaTeX. step_4_conclusion은 반드시 확정 정답으로 끝나야 합니다.
2. final_answer_echo: 확정 정답을 그대로 다시 적으십시오 (검증용).
3. hint_1~3: 정답을 말하지 않는 질문형 발문. 1단계 관찰 → 2단계 전략 → 3단계 정답 직전 징검다리.
4. 학년({grade}) 범위를 넘는 개념 금지. 초등이면 미지수 x, y 방정식 대신 □, 선분도, 거꾸로 생각하기를 쓰십시오.
5. seed_misconceptions: 학생들이 실제로 많이 쓰는 오답 1~2개와 교정 발문.'''


def regen_one(it):
    parts = [regen_prompt(it)]
    pdf = os.path.join(INPUT_PDF_DIR, str(it.get("pdf_source") or ""))
    if it.get("pdf_source") and os.path.exists(pdf):
        img = page_image_part(pdf, int(it.get("detected_page_num") or 0))
        if img is not None:
            parts.append(img)

    out = call_gemini(parts, REGEN_SCHEMA, max_tokens=8192)
    if not isinstance(out, dict) or not out.get("step_1_concept"):
        return False, "응답 없음"

    status, _ = compare_answers(out.get("final_answer_echo"), it.get("answer"))
    if status not in TRUSTED_STATUSES:
        return False, f"재생성 해설이 확정 정답과 다름 ({out.get('final_answer_echo')})"

    for k in ("step_1_concept", "step_2_approach", "step_3_process", "step_4_conclusion"):
        it[k] = out.get(k)
    it["tutor_hints"] = {
        "hint_1_nudge": out.get("hint_1_nudge", ""),
        "hint_2_strategy": out.get("hint_2_strategy", ""),
        "hint_3_scaffold": out.get("hint_3_scaffold", ""),
    }
    it["seed_misconceptions"] = out.get("seed_misconceptions") or []
    it["solution_grounded"] = True
    return True, ""


def regen_file(v2_path):
    with open(v2_path, encoding="utf-8") as f:
        items = json.load(f)
    targets = [it for it in items if needs_regen(it)]
    if not targets:
        print(f"✅ [{os.path.basename(v2_path)}] 재생성 대상 없음")
        return
    print(f"🔁 [{os.path.basename(v2_path)}] 재생성 대상 {len(targets)}문항")
    ok_cnt = 0
    for i, it in enumerate(targets, 1):
        ok, why = regen_one(it)
        if ok:
            ok_cnt += 1
        else:
            prev = it.get("answer_verification_note") or ""
            it["answer_verification_note"] = (prev + " | " if prev else "") + f"재생성 실패: {why}"
            if it.get("answer_verification_status") == MISMATCH:
                it["answer_verification_status"] = NEEDS_HUMAN
        print(f"  [{i}/{len(targets)}] {it.get('final_printed_page')}쪽 {it.get('question_number')}번 → {'완료' if ok else '실패: ' + why}")
        with open(v2_path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(items, f, ensure_ascii=False, indent=2)
        os.replace(v2_path + ".tmp", v2_path)
    print(f"🎉 재생성 완료 {ok_cnt}/{len(targets)} (실패분은 사람 확인 대상으로 전환)")


kw = input("🎯 재생성할 파일명 일부 (전체는 Enter): ").strip()
for p in sorted(glob.glob(os.path.join(V2_DIR, "*_Problems_V2.json"))):
    if not kw or kw in os.path.basename(p):
        regen_file(p)"""

CELL_EXPORT = r"""# =========================================================
# 4. 검수 CSV 내보내기 (엑셀에서 바로 열림)
#    검수자는 final_answer 칸에 확정 정답을 적고 저장 → 5번 셀로 다시 가져오기
# =========================================================

REVIEW_COLUMNS = ["question_id", "file", "page", "question_number", "sub_num", "sub_sub_num",
                  "status", "note", "ai_answer", "official_answer", "question", "final_answer", "reviewer_memo"]


def export_review(v2_path):
    with open(v2_path, encoding="utf-8") as f:
        items = json.load(f)
    rows = [
        it for it in items
        if it.get("answer_verification_status") in (NEEDS_HUMAN, NO_OFFICIAL)
        or (it.get("answer_verification_status") == MISMATCH and not it.get("solution_grounded"))
    ]
    if not rows:
        print(f"✅ [{os.path.basename(v2_path)}] 사람 검수 대상 없음")
        return
    out = os.path.join(REVIEW_DIR, os.path.basename(v2_path).replace("_Problems_V2.json", "_검수.csv"))
    with open(out, "w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=REVIEW_COLUMNS)
        w.writeheader()
        for it in rows:
            w.writerow({
                "question_id": it.get("question_id"),
                "file": os.path.basename(v2_path),
                "page": it.get("final_printed_page"),
                "question_number": it.get("question_number"),
                "sub_num": it.get("sub_num", 0),
                "sub_sub_num": it.get("sub_sub_num", 0),
                "status": it.get("answer_verification_status"),
                "note": it.get("answer_verification_note") or "",
                "ai_answer": it.get("ai_answer") or "",
                "official_answer": it.get("official_answer") or "",
                "question": re.sub(r"\s+", " ", str(it.get("question") or ""))[:200],
                "final_answer": "",
                "reviewer_memo": "",
            })
    print(f"📝 검수 CSV 저장: {out} ({len(rows)}문항)")


for p in sorted(glob.glob(os.path.join(V2_DIR, "*_Problems_V2.json"))):
    export_review(p)"""

CELL_IMPORT = r"""# =========================================================
# 5. 검수 완료 CSV 가져오기 → HUMAN_RESOLVED 확정
#    - final_answer를 적은 행만 반영
#    - 확정 정답이 AI 답과 같으면 해설·힌트를 그대로 신뢰
#    - 다르면 solution_grounded=False → 3번 셀을 다시 돌리면 확정 정답 기준으로 재생성
# =========================================================

reviewer = input("👤 검수자 이름: ").strip() or "검수자"

for csv_path in sorted(glob.glob(os.path.join(REVIEW_DIR, "*_검수.csv"))):
    with open(csv_path, encoding="utf-8-sig") as f:
        decided = {r["question_id"]: r for r in csv.DictReader(f) if str(r.get("final_answer") or "").strip()}
    if not decided:
        continue
    v2_name = os.path.basename(csv_path).replace("_검수.csv", "_Problems_V2.json")
    v2_path = os.path.join(V2_DIR, v2_name)
    if not os.path.exists(v2_path):
        print(f"⚠️ {v2_name} 없음 → 건너뜀")
        continue
    with open(v2_path, encoding="utf-8") as f:
        items = json.load(f)
    applied = 0
    for it in items:
        r = decided.get(str(it.get("question_id")))
        if not r:
            continue
        final = r["final_answer"].strip()
        same_as_ai = compare_answers(it.get("ai_answer"), final)[0] in TRUSTED_STATUSES
        it["answer"] = final
        if not it.get("official_answer"):
            it["official_answer"] = final
        it["answer_source"] = "TEACHER"
        it["answer_verification_status"] = HUMAN_RESOLVED
        memo = r.get("reviewer_memo", "").strip()
        it["answer_verification_note"] = f"{reviewer} 확정" + (f": {memo}" if memo else "")
        it["solution_grounded"] = bool(same_as_ai or it.get("solution_grounded"))
        applied += 1
    with open(v2_path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(items, f, ensure_ascii=False, indent=2)
    os.replace(v2_path + ".tmp", v2_path)
    print(f"✅ [{v2_name}] 검수 확정 {applied}문항 반영 (정답이 바뀐 문항은 3번 셀로 재생성하세요)")"""


def code_cell(cid, src):
    return {"cell_type": "code", "execution_count": None, "metadata": {"id": cid}, "outputs": [],
            "source": src.splitlines(keepends=True)}


def md_cell(cid, src):
    return {"cell_type": "markdown", "metadata": {"id": cid}, "source": src.splitlines(keepends=True)}


engine_cell_src = (
    "# =========================================================\n"
    "# 대조 엔진 (로컬 단위 테스트 통과본 answer_key_compare.py 원문)\n"
    "# =========================================================\n" + ENGINE_SRC
    + "\n\nprint('✅ 대조 엔진 로드 완료')\n"
)

nb = {
    "nbformat": 4,
    "nbformat_minor": 0,
    "metadata": {
        "colab": {"provenance": [], "name": "정답지_대조검증_V2.ipynb"},
        "kernelspec": {"name": "python3", "display_name": "Python 3"},
        "language_info": {"name": "python"},
    },
    "cells": [
        md_cell("ak_intro", MD_INTRO),
        code_cell("ak_setup", CELL_SETUP),
        code_cell("ak_config", CELL_CONFIG),
        code_cell("ak_engine", engine_cell_src),
        code_cell("ak_load", CELL_LOAD_KEY),
        code_cell("ak_apply", CELL_APPLY),
        code_cell("ak_regen", CELL_REGEN),
        code_cell("ak_export", CELL_EXPORT),
        code_cell("ak_import", CELL_IMPORT),
    ],
}

with open(OUT_PATH, "w", encoding="utf-8") as f:
    json.dump(nb, f, ensure_ascii=False, indent=1)
print("written:", OUT_PATH)
