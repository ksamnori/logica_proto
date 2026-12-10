# -*- coding: utf-8 -*-
"""
로지카 공식 정답지 대조 엔진 (answer_key_compare.py)

AI가 풀어서 만든 정답(ai_answer)과 출판사 공식 정답지(official_answer)를 비교해
DB의 answer_verification_status 값을 결정합니다.

    MATCH_EXACT       표기까지 같음
    MATCH_EQUIVALENT  표기만 다르고 수학적으로 같음 (1/2 = 0.5 = \\frac{1}{2}, ③ = 3, 12 cm = 12)
    MISMATCH          다름 → 해설·힌트를 공식 정답 기준으로 재생성
    NEEDS_HUMAN       서술형·작도·식 형태 차이·순서만 다름 등 자동 판정 불가
    NO_OFFICIAL       공식 정답지에서 해당 문항을 찾지 못함

원칙: 애매하면 MATCH로 보내지 않고 NEEDS_HUMAN으로 보냅니다.
      (틀린 것을 맞다고 하는 것이, 맞는 것을 사람에게 한 번 더 보여주는 것보다 훨씬 위험합니다.)
"""

from __future__ import annotations

import re
import unicodedata
from fractions import Fraction

MATCH_EXACT = "MATCH_EXACT"
MATCH_EQUIVALENT = "MATCH_EQUIVALENT"
MISMATCH = "MISMATCH"
NEEDS_HUMAN = "NEEDS_HUMAN"
NO_OFFICIAL = "NO_OFFICIAL"
HUMAN_RESOLVED = "HUMAN_RESOLVED"

TRUSTED_STATUSES = {MATCH_EXACT, MATCH_EQUIVALENT}

CIRCLED_DIGITS = "①②③④⑤⑥⑦⑧⑨⑩"

DESCRIPTIVE_MARKERS = (
    "풀이참조", "해설참조", "풀이생략", "예시답안", "예시", "그림참조",
    "작도", "설명", "서술", "이유", "~", "풀이와같", "해설과같",
)

# 숫자 뒤에 붙는 단위·조수사 (비교 시 떼어내고, 차이는 메모로 남김)
UNIT_PATTERN = re.compile(
    r"(cm\^2|cm\^3|mm\^2|km\^2|m\^2|m\^3|"
    r"mm|cm|km|m|kg|mg|g|ml|l|°|%|"
    r"개|명|원|도|번째|번|가지|마리|권|장|살|시간|분|초|일|주|쪽|배|점|자루|송이|대|켤레|층|칸|줄|조각|묶음|봉지|상자|병|컵|걸음|바퀴|회|쌍)$"
)

LETTER_PATTERN = re.compile(r"[a-z가-힣]")


# ---------------------------------------------------------------------------
# 1. 정규화
# ---------------------------------------------------------------------------

def _to_halfwidth(s: str) -> str:
    """전각 영문·숫자·기호만 반각으로. ①·㉠·² 같은 의미 있는 기호는 보존합니다.
    (NFKC는 ①→1, ㉠→ᄀ, cm²→cm2 로 바꿔 빈칸 표시·단위 구분을 깨뜨립니다.)"""
    return "".join(
        chr(ord(c) - 0xFEE0) if 0xFF01 <= ord(c) <= 0xFF5E else (" " if c == "\u3000" else c)
        for c in s
    )


def normalize_text(raw) -> str:
    """LaTeX·전각문자·공백 차이를 없앤 비교용 문자열."""
    if raw is None:
        return ""
    s = _to_halfwidth(unicodedata.normalize("NFC", str(raw))).strip()
    if not s or s.lower() in ("null", "none"):
        return ""

    s = s.replace("−", "-").replace("–", "-").replace("—", "-").replace("－", "-")
    s = s.replace("＋", "+").replace("，", ",").replace("、", ",").replace("：", ":")
    s = s.replace("$", "")
    s = re.sub(r"\\(left|right|displaystyle|,|;|!|quad|qquad)", "", s)
    s = re.sub(r"\\(?:text|mathrm|textrm|mbox)\s*\{([^{}]*)\}", r"\1", s)
    s = re.sub(r"\\[dt]frac", r"\\frac", s)
    s = re.sub(r"\^\s*\{?\s*\\circ\s*\}?", "°", s)
    s = s.replace("\\circ", "°").replace("\\%", "%")
    s = s.replace("\\times", "×").replace("\\div", "÷").replace("\\cdot", "·")
    s = s.replace("㎠", "cm^2").replace("㎤", "cm^3").replace("㎡", "m^2").replace("㎥", "m^3")
    s = s.replace("²", "^2").replace("³", "^3")
    s = re.sub(r"\^\s*\{\s*(\d)\s*\}", r"^\1", s)
    s = re.sub(r"\s+", "", s)
    s = s.rstrip(".")
    return s.lower()


def is_descriptive_answer(official: str) -> bool:
    compact = re.sub(r"\s+", "", str(official or ""))
    if not compact:
        return False
    if any(m in compact for m in DESCRIPTIVE_MARKERS):
        return True
    return len(compact) > 60


def _choice_number(s: str):
    """'③', '3번', '③번' → 3 (객관식 보기 번호). 아니면 None."""
    m = re.fullmatch(r"([①-⑩])번?", s)
    if m:
        return CIRCLED_DIGITS.index(m.group(1)) + 1
    return None


def _strip_unit(s: str):
    m = UNIT_PATTERN.search(s)
    if m and m.start() > 0:
        return s[: m.start()], m.group(1)
    return s, ""


def parse_number(s: str):
    """정수·소수·분수·대분수를 정확한 Fraction으로. 실패 시 None."""
    if not s:
        return None
    t = re.sub(r"(?<=\d),(?=\d{3}(?:\D|$))", "", s)

    m = re.fullmatch(r"(-?)(\d+)\\frac\{(\d+)\}\{(\d+)\}", t)
    if m:
        sign = -1 if m.group(1) else 1
        whole, num, den = int(m.group(2)), int(m.group(3)), int(m.group(4))
        if den == 0:
            return None
        return sign * (Fraction(whole) + Fraction(num, den))

    m = re.fullmatch(r"(-?)\\frac\{(-?\d+(?:\.\d+)?)\}\{(-?\d+(?:\.\d+)?)\}", t)
    if m:
        try:
            den = Fraction(m.group(3))
            if den == 0:
                return None
            val = Fraction(m.group(2)) / den
            return -val if m.group(1) else val
        except (ValueError, ZeroDivisionError):
            return None

    m = re.fullmatch(r"(-?\d+(?:\.\d+)?)/(-?\d+(?:\.\d+)?)", t)
    if m:
        try:
            den = Fraction(m.group(2))
            if den == 0:
                return None
            return Fraction(m.group(1)) / den
        except (ValueError, ZeroDivisionError):
            return None

    if re.fullmatch(r"[+-]?\d+(?:\.\d+)?", t):
        try:
            return Fraction(t)
        except (ValueError, ZeroDivisionError):
            return None
    return None


def split_parts(s: str) -> list[str]:
    """여러 빈칸·소문항 답을 분리: '12,15' / '(1)12(2)15' / '㉠3㉡5'."""
    if not s:
        return []
    marked = re.split(r"\(\d+\)|[㉠-㉭]|[ⓐ-ⓩ]", s)
    marked = [p for p in marked if p]
    if len(marked) > 1:
        parts = marked
    else:
        protected = re.sub(r"(?<=\d),(?=\d{3}(?:\D|$))", "\u0000", s)
        parts = [p.replace("\u0000", ",") for p in re.split(r",|;|또는|or", protected)]
    return [p.strip(",") for p in parts if p.strip(",")]


# ---------------------------------------------------------------------------
# 2. 비교
# ---------------------------------------------------------------------------

def _part_equivalent(a: str, b: str, notes: list[str]) -> bool | None:
    """True=같음, False=다름, None=자동 판정 불가(사람 확인)."""
    if a == b:
        return True

    ca_choice, cb_choice = _choice_number(a), _choice_number(b)
    if ca_choice or cb_choice:
        na = ca_choice if ca_choice else (int(a) if a.isdigit() else None)
        nb = cb_choice if cb_choice else (int(b) if b.isdigit() else None)
        if na is not None and nb is not None:
            if na == nb:
                notes.append("객관식 번호 표기 차이")
                return True
            return False

    core_a, unit_a = _strip_unit(a)
    core_b, unit_b = _strip_unit(b)
    if unit_a and unit_b and unit_a != unit_b:
        return False

    fa, fb = parse_number(core_a), parse_number(core_b)
    if fa is not None and fb is not None:
        if fa != fb:
            return False
        if unit_a != unit_b:
            notes.append("단위 표기 차이")
        elif core_a != core_b:
            notes.append("수 표기 차이(분수·소수 등)")
        return True

    if core_a == core_b:
        if unit_a != unit_b:
            notes.append("단위 표기 차이")
        return True

    # 문자·식이 섞인 답은 형태만 다를 수 있으므로 사람 확인
    if LETTER_PATTERN.search(core_a) or LETTER_PATTERN.search(core_b):
        return None
    return False


def compare_answers(ai_answer, official_answer, problem_type: str | None = None):
    """(status, note) 반환."""
    official_raw = "" if official_answer is None else str(official_answer).strip()
    ai_raw = "" if ai_answer is None else str(ai_answer).strip()

    if not official_raw or official_raw.lower() in ("null", "none"):
        return NO_OFFICIAL, "공식 정답지에서 문항을 찾지 못함"

    if is_descriptive_answer(official_raw):
        return NEEDS_HUMAN, "서술형·풀이 참조형 정답"

    if not ai_raw or ai_raw.lower() in ("null", "none"):
        return MISMATCH, "AI 정답 없음"

    n_ai, n_off = normalize_text(ai_raw), normalize_text(official_raw)
    if n_ai == n_off:
        return MATCH_EXACT, ""

    pa, po = split_parts(n_ai), split_parts(n_off)
    if not pa or not po:
        return MISMATCH, ""
    if len(pa) != len(po):
        return MISMATCH, f"답 개수 다름 (AI {len(pa)}개 / 공식 {len(po)}개)"

    notes: list[str] = []
    results = [_part_equivalent(a, b, notes) for a, b in zip(pa, po)]
    if all(r is True for r in results):
        return MATCH_EQUIVALENT, ", ".join(dict.fromkeys(notes))

    if len(pa) > 1 and sorted(pa) == sorted(po):
        return NEEDS_HUMAN, "답은 같고 순서만 다름 (빈칸 순서 확인 필요)"

    if any(r is None for r in results) and not any(r is False for r in results):
        return NEEDS_HUMAN, "식·문자 형태 차이 (동치 여부 확인 필요)"

    return MISMATCH, ""


# ---------------------------------------------------------------------------
# 3. 문항 ↔ 정답지 매칭 키
# ---------------------------------------------------------------------------

def normalize_question_number(raw) -> str:
    s = _to_halfwidth(unicodedata.normalize("NFC", str(raw or ""))).strip()
    s = re.sub(r"\s+", "", s)
    s = re.sub(r"번$", "", s)
    s = re.sub(r"^0+(?=\d)", "", s)
    return s


def normalize_page(raw) -> str:
    digits = re.sub(r"\D", "", str(raw or ""))
    return digits.lstrip("0") or ""


def _to_int(v) -> int:
    try:
        return int(v or 0)
    except (TypeError, ValueError):
        return 0


def make_key(page, question_number, sub_num=0, sub_sub_num=0) -> tuple:
    return (normalize_page(page), normalize_question_number(question_number), _to_int(sub_num), _to_int(sub_sub_num))


def build_key_map(official_rows: list[dict]) -> dict:
    """공식 정답지 행 목록 → {(쪽, 번호, 소문항, 소소문항): 정답}"""
    key_map: dict = {}
    for row in official_rows:
        key = make_key(row.get("page"), row.get("question_number"), row.get("sub_num"), row.get("sub_sub_num"))
        ans = str(row.get("answer") or "").strip()
        if key[0] and key[1] and ans:
            key_map[key] = ans
    return key_map


def lookup_official(key_map: dict, item: dict):
    page = item.get("final_printed_page") or item.get("page_number")
    qnum = item.get("question_number")
    sub, subsub = _to_int(item.get("sub_num")), _to_int(item.get("sub_sub_num"))

    for key in (
        make_key(page, qnum, sub, subsub),
        make_key(page, qnum, sub, 0),
    ):
        if key in key_map:
            return key_map[key]
    return None


# ---------------------------------------------------------------------------
# 4. V2 문항 JSON에 대조 결과 반영
# ---------------------------------------------------------------------------

def apply_official_answers(items: list[dict], key_map: dict) -> dict:
    """
    각 문항에 대조 결과를 기록하고 통계를 반환합니다.
    - 공식 정답이 있으면 answer를 공식 정답으로 교체 (answer_source = OFFICIAL_KEY)
    - AI가 처음 낸 답은 ai_answer에 보존 (재실행해도 덮어쓰지 않음)
    - 일치한 문항만 solution_grounded = True (해설·발문 신뢰 가능)
    - 이미 사람이 확정(HUMAN_RESOLVED)한 문항은 건드리지 않음
    """
    stats = {MATCH_EXACT: 0, MATCH_EQUIVALENT: 0, MISMATCH: 0, NEEDS_HUMAN: 0, NO_OFFICIAL: 0, "SKIPPED_HUMAN": 0}

    for item in items:
        if item.get("answer_verification_status") == HUMAN_RESOLVED:
            stats["SKIPPED_HUMAN"] += 1
            continue

        if not item.get("ai_answer"):
            item["ai_answer"] = item.get("answer")

        official = lookup_official(key_map, item)
        status, note = compare_answers(item.get("ai_answer"), official, item.get("problem_type"))

        if official:
            item["official_answer"] = official
            item["answer"] = official
            item["answer_source"] = "OFFICIAL_KEY"
        else:
            item["answer_source"] = "AI"

        item["answer_verification_status"] = status
        item["answer_verification_note"] = note or None
        item["solution_grounded"] = status in TRUSTED_STATUSES
        stats[status] += 1

    return stats
