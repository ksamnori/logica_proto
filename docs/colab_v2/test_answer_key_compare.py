# -*- coding: utf-8 -*-
"""answer_key_compare.py 단위 테스트 (로컬 실행: python test_answer_key_compare.py)"""

import sys
import os

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from answer_key_compare import (  # noqa: E402
    MATCH_EQUIVALENT,
    MATCH_EXACT,
    MISMATCH,
    NEEDS_HUMAN,
    NO_OFFICIAL,
    HUMAN_RESOLVED,
    apply_official_answers,
    build_key_map,
    compare_answers,
)

CASES = [
    # (AI 답, 공식 답, 기대 상태, 설명)
    ("24", "24", MATCH_EXACT, "같은 정수"),
    ("$12$", "12", MATCH_EXACT, "달러 기호 차이"),
    ("-3", "－3", MATCH_EXACT, "전각 마이너스"),
    ("84^{\\circ}", "84°", MATCH_EXACT, "각도 기호 표기"),
    ("1/2", "\\frac{1}{2}", MATCH_EQUIVALENT, "분수 표기"),
    ("0.5", "\\dfrac{1}{2}", MATCH_EQUIVALENT, "소수 vs 분수"),
    ("2\\frac{1}{3}", "7/3", MATCH_EQUIVALENT, "대분수 vs 가분수"),
    ("1,000", "1000", MATCH_EQUIVALENT, "천 단위 쉼표"),
    ("3", "③", MATCH_EQUIVALENT, "객관식 번호 표기"),
    ("12\\text{ cm}", "12", MATCH_EQUIVALENT, "단위 유무"),
    ("12개", "12", MATCH_EQUIVALENT, "조수사 유무"),
    ("12 cm²", "12 cm^{2}", MATCH_EXACT, "넓이 단위 표기"),
    ("12cm²", "12cm", MISMATCH, "넓이 단위 vs 길이 단위"),
    ("㉠ 3 ㉡ 5", "3, 5", MATCH_EQUIVALENT, "㉠㉡ 빈칸 표기"),
    ("(1) 12 (2) 15", "12, 15", MATCH_EQUIVALENT, "소문항 표기 방식"),
    ("12cm", "12m", MISMATCH, "단위가 다름"),
    ("24", "12", MISMATCH, "값이 다름"),
    ("2", "④", MISMATCH, "객관식 번호 다름"),
    ("12", "12, 15", MISMATCH, "답 개수 다름"),
    ("", "5", MISMATCH, "AI 답 없음"),
    ("3, 5", "5, 3", NEEDS_HUMAN, "순서만 다름"),
    ("2x+3", "3+2x", NEEDS_HUMAN, "식 형태 차이"),
    ("8", "풀이 참조", NEEDS_HUMAN, "서술형"),
    ("5", "", NO_OFFICIAL, "공식 정답 없음"),
    ("5", None, NO_OFFICIAL, "공식 정답 None"),
]


def run_compare_tests() -> int:
    failed = 0
    for ai, off, expected, desc in CASES:
        status, note = compare_answers(ai, off)
        ok = status == expected
        failed += 0 if ok else 1
        mark = "OK  " if ok else "FAIL"
        print(f"[{mark}] {desc:<18} AI={ai!r:<22} 공식={off!r:<18} → {status} {('(' + note + ')') if note else ''}")
    return failed


def run_apply_tests() -> int:
    official_rows = [
        {"page": "12", "question_number": "3", "sub_num": 0, "answer": "24"},
        {"page": "12", "question_number": "4", "sub_num": 1, "answer": "\\frac{1}{2}"},
        {"page": "13", "question_number": "확인 2", "sub_num": 0, "answer": "③"},
    ]
    key_map = build_key_map(official_rows)
    items = [
        {"question_id": "a", "final_printed_page": "12", "question_number": "3", "sub_num": 0, "answer": "24"},
        {"question_id": "b", "final_printed_page": "12", "question_number": "4", "sub_num": 1, "answer": "0.5"},
        {"question_id": "c", "final_printed_page": "13", "question_number": "확인2", "sub_num": 0, "answer": "2"},
        {"question_id": "d", "final_printed_page": "14", "question_number": "1", "sub_num": 0, "answer": "7"},
        {"question_id": "e", "final_printed_page": "12", "question_number": "3", "sub_num": 0, "answer": "99",
         "answer_verification_status": HUMAN_RESOLVED},
    ]
    stats = apply_official_answers(items, key_map)
    by_id = {it["question_id"]: it for it in items}

    checks = [
        (by_id["a"]["answer_verification_status"] == MATCH_EXACT, "a: 일치"),
        (by_id["b"]["answer_verification_status"] == MATCH_EQUIVALENT and by_id["b"]["answer"] == "\\frac{1}{2}",
         "b: 동치 + 공식 정답으로 교체"),
        (by_id["b"]["ai_answer"] == "0.5", "b: AI 정답 보존"),
        (by_id["c"]["answer_verification_status"] == MISMATCH and by_id["c"]["solution_grounded"] is False,
         "c: 불일치(번호 공백 차이 매칭) + 해설 불신"),
        (by_id["d"]["answer_verification_status"] == NO_OFFICIAL and by_id["d"]["answer_source"] == "AI",
         "d: 정답지 없음 → AI 정답 유지"),
        (by_id["e"]["answer"] == "99" and stats["SKIPPED_HUMAN"] == 1, "e: 사람 확정 문항은 건드리지 않음"),
    ]

    # 재실행 시 AI 원래 답이 공식 답으로 덮이지 않는지
    apply_official_answers(items, key_map)
    checks.append((by_id["c"]["ai_answer"] == "2", "재실행해도 ai_answer 보존"))

    failed = 0
    for ok, desc in checks:
        failed += 0 if ok else 1
        print(f"[{'OK  ' if ok else 'FAIL'}] {desc}")
    print("통계:", stats)
    return failed


if __name__ == "__main__":
    total_failed = run_compare_tests() + run_apply_tests()
    print(f"\n실패 {total_failed}건")
    sys.exit(1 if total_failed else 0)
