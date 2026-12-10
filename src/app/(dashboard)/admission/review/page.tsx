// src/app/(dashboard)/admission/review/page.tsx
"use client";

import React, { useEffect, useState, useRef, Suspense, memo } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { forceCompleteHomeworkBatchAction } from "@/app/actions/auth";
import { isConfidentialExamText } from "@/lib/confidentialExamGuard";
import { sanitizeExamItemsAction } from "@/app/actions/clinicActions";
import {
  dedupeExamItems,
  fetchQuestionsWithFallback,
  normalizeExamQuestionId,
  resolveQuestionOrPlaceholder,
} from "@/lib/examItemIntegrity";
import { triggerRealtimeQuestionCalibration } from "@/lib/questionRateCalibrationClient";
import {
  isCompletedGradeCode,
  isIncompleteGradeCode,
  shouldPreferAnswerCandidate,
} from "@/lib/gradingCodes";
import QuestionIssueReportButton from "@/components/common/QuestionIssueReportButton";

const isAdmissionExamType = (typeStr?: string | null): boolean =>
  Boolean(typeStr && (typeStr.includes("입학테스트") || typeStr.includes("진단평가")));

const isPeriodicEvalExamType = (typeStr?: string | null): boolean =>
  Boolean(
    typeStr &&
      (typeStr.includes("분기평가") ||
        typeStr.includes("분기테스트") ||
        typeStr.includes("중간평가") ||
        typeStr.includes("중간테스트"))
  );

// 🌟 [내장 헬퍼] 진단평가 2610 기준표 로더 및 배점 정규화 유틸리티 (외부 파일 의존성 제거)
const FALLBACK_META_2610_INLINE: any[] = [{"standard_name": "2-2", "question_number": 1, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "2-2", "question_number": 2, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "2-2", "question_number": 3, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "2-2", "question_number": 4, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "2-2", "question_number": 5, "math_category": "측정", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "2-2", "question_number": 6, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "2-2", "question_number": 7, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "2-2", "question_number": 8, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "2-2", "question_number": 9, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "2-2", "question_number": 10, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "2-2", "question_number": 11, "math_category": "수와 연산", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "2-2", "question_number": 12, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "2-2", "question_number": 13, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "2-2", "question_number": 14, "math_category": "수와 연산", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "2-2", "question_number": 15, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "2-2", "question_number": 16, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "2-2", "question_number": 17, "math_category": "수와 연산", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "2-2", "question_number": 18, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "2-2", "question_number": 19, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "2-2", "question_number": 20, "math_category": "측정", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "2-2", "question_number": 21, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "2-2", "question_number": 22, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "2-2", "question_number": 23, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "2-2", "question_number": 24, "math_category": "수와 연산", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "2-2", "question_number": 25, "math_category": "측정", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "2-2", "question_number": 26, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "2-2", "question_number": 27, "math_category": "수와 연산", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "2-2", "question_number": 28, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "2-2", "question_number": 29, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "2-2", "question_number": 30, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "3-1", "question_number": 1, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "3-1", "question_number": 2, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "3-1", "question_number": 3, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "3-1", "question_number": 4, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "3-1", "question_number": 5, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "3-1", "question_number": 6, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "3-1", "question_number": 7, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "3-1", "question_number": 8, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "3-1", "question_number": 9, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "3-1", "question_number": 10, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "3-1", "question_number": 11, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "3-1", "question_number": 12, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "3-1", "question_number": 13, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "3-1", "question_number": 14, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-1", "question_number": 15, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-1", "question_number": 16, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-1", "question_number": 17, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-1", "question_number": 18, "math_category": "수와 연산", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-1", "question_number": 19, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-1", "question_number": 20, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-1", "question_number": 21, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "3-1", "question_number": 22, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "3-1", "question_number": 23, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "3-1", "question_number": 24, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "3-1", "question_number": 25, "math_category": "측정", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "3-1", "question_number": 26, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-1", "question_number": 27, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-1", "question_number": 28, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-1", "question_number": 29, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "3-1", "question_number": 30, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "3-2", "question_number": 1, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "3-2", "question_number": 2, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "3-2", "question_number": 3, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "3-2", "question_number": 4, "math_category": "수와 연산", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "3-2", "question_number": 5, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "3-2", "question_number": 6, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "3-2", "question_number": 7, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "3-2", "question_number": 8, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "3-2", "question_number": 9, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "3-2", "question_number": 10, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "3-2", "question_number": 11, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "3-2", "question_number": 12, "math_category": "수와 연산", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "3-2", "question_number": 13, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "3-2", "question_number": 14, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-2", "question_number": 15, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-2", "question_number": 16, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-2", "question_number": 17, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-2", "question_number": 18, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-2", "question_number": 19, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-2", "question_number": 20, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-2", "question_number": 21, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "3-2", "question_number": 22, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "3-2", "question_number": 23, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "3-2", "question_number": 24, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "3-2", "question_number": 25, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "3-2", "question_number": 26, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-2", "question_number": 27, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-2", "question_number": 28, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "3-2", "question_number": 29, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "3-2", "question_number": 30, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "4-1", "question_number": 1, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "4-1", "question_number": 2, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "4-1", "question_number": 3, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "4-1", "question_number": 4, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "4-1", "question_number": 5, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "4-1", "question_number": 6, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "4-1", "question_number": 7, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "4-1", "question_number": 8, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "4-1", "question_number": 9, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "4-1", "question_number": 10, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "4-1", "question_number": 11, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "4-1", "question_number": 12, "math_category": "측정", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "4-1", "question_number": 13, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "4-1", "question_number": 14, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-1", "question_number": 15, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-1", "question_number": 16, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-1", "question_number": 17, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-1", "question_number": 18, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-1", "question_number": 19, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-1", "question_number": 20, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-1", "question_number": 21, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "4-1", "question_number": 22, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "4-1", "question_number": 23, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "4-1", "question_number": 24, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "4-1", "question_number": 25, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "4-1", "question_number": 26, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-1", "question_number": 27, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-1", "question_number": 28, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-1", "question_number": 29, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "4-1", "question_number": 30, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "4-2", "question_number": 1, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "4-2", "question_number": 2, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "4-2", "question_number": 3, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "4-2", "question_number": 4, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "4-2", "question_number": 5, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "4-2", "question_number": 6, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "4-2", "question_number": 7, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "4-2", "question_number": 8, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "4-2", "question_number": 9, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "4-2", "question_number": 10, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "4-2", "question_number": 11, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "4-2", "question_number": 12, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "4-2", "question_number": 13, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "4-2", "question_number": 14, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-2", "question_number": 15, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-2", "question_number": 16, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-2", "question_number": 17, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-2", "question_number": 18, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-2", "question_number": 19, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-2", "question_number": 20, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-2", "question_number": 21, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "4-2", "question_number": 22, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "4-2", "question_number": 23, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "4-2", "question_number": 24, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "4-2", "question_number": 25, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "4-2", "question_number": 26, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-2", "question_number": 27, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-2", "question_number": 28, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "4-2", "question_number": 29, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "4-2", "question_number": 30, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "5-1", "question_number": 1, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "5-1", "question_number": 2, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "5-1", "question_number": 3, "math_category": "수와 연산", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "5-1", "question_number": 4, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "5-1", "question_number": 5, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "5-1", "question_number": 6, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "5-1", "question_number": 7, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "5-1", "question_number": 8, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "5-1", "question_number": 9, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "5-1", "question_number": 10, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "5-1", "question_number": 11, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "5-1", "question_number": 12, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "5-1", "question_number": 13, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "5-1", "question_number": 14, "math_category": "수와 연산", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-1", "question_number": 15, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-1", "question_number": 16, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-1", "question_number": 17, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-1", "question_number": 18, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-1", "question_number": 19, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-1", "question_number": 20, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-1", "question_number": 21, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "5-1", "question_number": 22, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "5-1", "question_number": 23, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "5-1", "question_number": 24, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "5-1", "question_number": 25, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "5-1", "question_number": 26, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-1", "question_number": 27, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-1", "question_number": 28, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-1", "question_number": 29, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "5-1", "question_number": 30, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "5-2", "question_number": 1, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "5-2", "question_number": 2, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "5-2", "question_number": 3, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "5-2", "question_number": 4, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "5-2", "question_number": 5, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "5-2", "question_number": 6, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "5-2", "question_number": 7, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "5-2", "question_number": 8, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "5-2", "question_number": 9, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "5-2", "question_number": 10, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "5-2", "question_number": 11, "math_category": "측정", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "5-2", "question_number": 12, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "5-2", "question_number": 13, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "5-2", "question_number": 14, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-2", "question_number": 15, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-2", "question_number": 16, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-2", "question_number": 17, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-2", "question_number": 18, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-2", "question_number": 19, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-2", "question_number": 20, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-2", "question_number": 21, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "5-2", "question_number": 22, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "5-2", "question_number": 23, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "5-2", "question_number": 24, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "5-2", "question_number": 25, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "5-2", "question_number": 26, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-2", "question_number": 27, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-2", "question_number": 28, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "5-2", "question_number": 29, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "5-2", "question_number": 30, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "6-1", "question_number": 1, "math_category": "측정", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "6-1", "question_number": 2, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "6-1", "question_number": 3, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "6-1", "question_number": 4, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "6-1", "question_number": 5, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "6-1", "question_number": 6, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "6-1", "question_number": 7, "math_category": "수와 연산", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "6-1", "question_number": 8, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "6-1", "question_number": 9, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "6-1", "question_number": 10, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "6-1", "question_number": 11, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "6-1", "question_number": 12, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "6-1", "question_number": 13, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "6-1", "question_number": 14, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-1", "question_number": 15, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-1", "question_number": 16, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-1", "question_number": 17, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-1", "question_number": 18, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-1", "question_number": 19, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-1", "question_number": 20, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-1", "question_number": 21, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "6-1", "question_number": 22, "math_category": "수와 연산", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "6-1", "question_number": 23, "math_category": "확률과 통계", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "6-1", "question_number": 24, "math_category": "수와 연산", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "6-1", "question_number": 25, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "6-1", "question_number": 26, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-1", "question_number": 27, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-1", "question_number": 28, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-1", "question_number": 29, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "6-1", "question_number": 30, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "6-2", "question_number": 1, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "6-2", "question_number": 2, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "6-2", "question_number": 3, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "6-2", "question_number": 4, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "6-2", "question_number": 5, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "6-2", "question_number": 6, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "6-2", "question_number": 7, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "6-2", "question_number": 8, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "6-2", "question_number": 9, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "6-2", "question_number": 10, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "6-2", "question_number": 11, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "6-2", "question_number": 12, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "6-2", "question_number": 13, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "6-2", "question_number": 14, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-2", "question_number": 15, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-2", "question_number": 16, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-2", "question_number": 17, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-2", "question_number": 18, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-2", "question_number": 19, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-2", "question_number": 20, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-2", "question_number": 21, "math_category": "측정", "is_calc_sense": false, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "6-2", "question_number": 22, "math_category": "측정", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "6-2", "question_number": 23, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "6-2", "question_number": 24, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "6-2", "question_number": 25, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "6-2", "question_number": 26, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-2", "question_number": 27, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-2", "question_number": 28, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "6-2", "question_number": 29, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "6-2", "question_number": 30, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "7-1", "question_number": 1, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "7-1", "question_number": 2, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "7-1", "question_number": 3, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "7-1", "question_number": 4, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "7-1", "question_number": 5, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "7-1", "question_number": 6, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "7-1", "question_number": 7, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "7-1", "question_number": 8, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "7-1", "question_number": 9, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "7-1", "question_number": 10, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "7-1", "question_number": 11, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "7-1", "question_number": 12, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "7-1", "question_number": 13, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "7-1", "question_number": 14, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "7-1", "question_number": 15, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "7-1", "question_number": 16, "math_category": "확률과 통계", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "7-1", "question_number": 17, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "7-1", "question_number": 18, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "7-1", "question_number": 19, "math_category": "규칙과 논리", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "7-1", "question_number": 20, "math_category": "측정", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "7-1", "question_number": 21, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": false, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "7-1", "question_number": 22, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "7-1", "question_number": 23, "math_category": "측정", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 1, "assigned_score": 2.0}, {"standard_name": "7-1", "question_number": 24, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 2, "assigned_score": 3.0}, {"standard_name": "7-1", "question_number": 25, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": false, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": true, "difficulty_level": 3, "assigned_score": 3.0}, {"standard_name": "7-1", "question_number": 26, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": false, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "7-1", "question_number": 27, "math_category": "수와 연산", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "7-1", "question_number": 28, "math_category": "규칙과 논리", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": false, "difficulty_level": 4, "assigned_score": 4.0}, {"standard_name": "7-1", "question_number": 29, "math_category": "도형", "is_calc_sense": false, "is_spatial_perception": true, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}, {"standard_name": "7-1", "question_number": 30, "math_category": "도형", "is_calc_sense": true, "is_spatial_perception": false, "is_logical_reasoning": true, "is_background_knowledge": true, "is_thinking_ability": true, "is_task_persistence": true, "difficulty_level": 5, "assigned_score": 5.0}];

function _toBoolStd(v: any): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    return ["true", "t", "1", "y", "yes", "o", "○", "◯", "●", "v", "✓", "✔", "해당"].includes(s);
  }
  return false;
}

function _toNumberStd(v: any, fallback = 0): number {
  if (v === undefined || v === null || v === "") return fallback;
  if (typeof v === "number") return Number.isFinite(v) ? v : fallback;
  const cleaned = String(v).replace(/[^0-9.-]/g, "");
  const parsed = parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function _toIntStd(v: any, fallback = 0): number {
  if (v === undefined || v === null || v === "") return fallback;
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v);
  const match = String(v).match(/\d+/);
  return match ? parseInt(match[0], 10) : fallback;
}

function _normalizeMathCatStd(rawCat: any): string {
  const s = String(rawCat ?? "").trim();
  if (!s) return "수와 연산";
  if (s.includes("도형")) return "도형";
  if (s.includes("측정")) return "측정";
  if (s.includes("확률") || s.includes("통계") || s.includes("자료") || s.includes("가능성") || s.includes("확·통")) return "확률과 통계";
  if (s.includes("규칙") || s.includes("논리") || s.includes("패턴")) return s === "규칙성" ? "규칙성" : "규칙과 논리";
  if (s.includes("수") || s.includes("연산") || s.includes("계산") || s.includes("방정식") || s.includes("문자") || s.includes("함수")) return "수와 연산";
  return s;
}

function _normalizeMetaRowStd(raw: any, indexFallback = 1) {
  const qNum = _toIntStd(raw?.question_number ?? raw?.q_num ?? raw?.question_no ?? raw?.no, indexFallback);
  const assignedScore = _toNumberStd(raw?.assigned_score ?? raw?.score ?? raw?.max_score ?? raw?.point, 0);
  const diffRaw = _toIntStd(raw?.difficulty_level ?? raw?.difficulty ?? raw?.level ?? raw?.lv, 3);
  const difficultyLevel = Math.min(5, Math.max(1, diffRaw || 3));
  const mathCategory = _normalizeMathCatStd(raw?.math_category ?? raw?.category ?? raw?.domain ?? raw?.area);

  const isCalcSense = _toBoolStd(raw?.is_calc_sense ?? raw?.calc_sense ?? raw?.sense);
  const isSpatial = _toBoolStd(raw?.is_spatial_perception ?? raw?.spatial_perception ?? raw?.is_spatial_percep ?? raw?.spatial_percep ?? raw?.spatial ?? raw?.space);
  const isLogic = _toBoolStd(raw?.is_logical_reasoning ?? raw?.logical_reasoning ?? raw?.is_logical_reason ?? raw?.logical_reason ?? raw?.logic);
  const isKnowledge = _toBoolStd(raw?.is_background_knowledge ?? raw?.background_knowledge ?? raw?.is_knowledge ?? raw?.knowledge);
  const isThinking = _toBoolStd(raw?.is_thinking_ability ?? raw?.thinking_ability ?? raw?.is_thinking ?? raw?.thinking);
  const isPersistence = _toBoolStd(raw?.is_task_persistence ?? raw?.task_persistence ?? raw?.is_persistence ?? raw?.persistence);

  return {
    ...raw,
    question_number: qNum,
    assigned_score: assignedScore,
    difficulty_level: difficultyLevel,
    math_category: mathCategory,
    is_calc_sense: isCalcSense,
    is_spatial_perception: isSpatial,
    is_logical_reasoning: isLogic,
    is_background_knowledge: isKnowledge,
    is_thinking_ability: isThinking,
    is_task_persistence: isPersistence,
    calc_sense: isCalcSense,
    spatial_perception: isSpatial,
    logical_reasoning: isLogic,
    background_knowledge: isKnowledge,
    thinking_ability: isThinking,
    task_persistence: isPersistence,
  };
}

function _buildBaselineStd(metaRows: any[], rawBaselineRow?: any) {
  const fromMeta: any = {
    max_geometry: 0, max_measure: 0, max_stat: 0, max_rule: 0, max_calc: 0,
    max_calc_sense: 0, max_spatial: 0, max_logic: 0,
    max_knowledge: 0, max_thinking: 0, max_persistence: 0,
    max_diff_1: 0, max_diff_2: 0, max_diff_3: 0, max_diff_4: 0, max_diff_5: 0,
    max_total_score: 0,
  };

  metaRows.forEach((m) => {
    const s = _toNumberStd(m.assigned_score, 0);
    fromMeta.max_total_score += s;
    if (m.math_category === "도형") fromMeta.max_geometry += s;
    else if (m.math_category === "측정") fromMeta.max_measure += s;
    else if (m.math_category === "확률과 통계") fromMeta.max_stat += s;
    else if (m.math_category === "규칙과 논리" || m.math_category === "규칙성") fromMeta.max_rule += s;
    else if (m.math_category === "수와 연산") fromMeta.max_calc += s;

    if (m.is_calc_sense) fromMeta.max_calc_sense += s;
    if (m.is_spatial_perception) fromMeta.max_spatial += s;
    if (m.is_logical_reasoning) fromMeta.max_logic += s;
    if (m.is_background_knowledge) fromMeta.max_knowledge += s;
    if (m.is_thinking_ability) fromMeta.max_thinking += s;
    if (m.is_task_persistence) fromMeta.max_persistence += s;

    const d = m.difficulty_level;
    if (d === 1) fromMeta.max_diff_1 += s;
    else if (d === 2) fromMeta.max_diff_2 += s;
    else if (d === 3) fromMeta.max_diff_3 += s;
    else if (d === 4) fromMeta.max_diff_4 += s;
    else if (d === 5) fromMeta.max_diff_5 += s;
  });

  Object.keys(fromMeta).forEach((k) => {
    fromMeta[k] = Math.round((fromMeta[k] + Number.EPSILON) * 10) / 10;
  });

  if (metaRows.length > 0 && fromMeta.max_total_score > 0) {
    return fromMeta;
  }
  if (!rawBaselineRow) return fromMeta;

  Object.keys(fromMeta).forEach((k) => {
    if (rawBaselineRow[k] !== undefined && rawBaselineRow[k] !== null && Number(rawBaselineRow[k]) > 0) {
      fromMeta[k] = _toNumberStd(rawBaselineRow[k], fromMeta[k]);
    }
  });
  return fromMeta;
}

function computeItemEarnedByStandard(
  ans: any,
  subScore: number,
  rawItemAssignedScore?: any,
  gcMap?: Record<string, any>,
  isAdmission = true
): { earned: number; isFullCorrect: boolean } {
  if (!ans) return { earned: 0, isFullCorrect: false };

  const code = String(ans.grading_code ?? "").trim();
  if (code) {
    let ratio = 0;
    const meta = gcMap ? gcMap[code] : null;
    if (meta) {
      if (isAdmission) {
        if (meta.admission_ratio !== undefined && meta.admission_ratio !== null) {
          ratio = Number(meta.admission_ratio) || 0;
          if (ratio > 1) ratio /= 100;
        } else if (["O", "TO", "a", "b", "c"].includes(code)) {
          ratio = 1.0;
        } else if (code === "RO") {
          ratio = 0.8;
        } else if (code === "q") {
          ratio = 0.0;
        } else {
          ratio = Number(meta.score_ratio) || 0;
          if (ratio > 1) ratio /= 100;
        }
      } else {
        ratio = Number(meta.score_ratio) || 0;
        if (ratio > 1) ratio /= 100;
      }
    } else {
      if (["O", "a", "b", "c"].includes(code)) ratio = 1.0;
      else if (code === "TO") ratio = isAdmission ? 1.0 : 0.8;
      else if (code === "RO") ratio = 0.8;
      else if (code === "q") ratio = isAdmission ? 0.0 : 0.5;
      else ratio = 0.0;
    }

    const earned = Math.round((subScore * ratio + Number.EPSILON) * 1000) / 1000;
    const isFullCorrect = ratio >= 0.99 || ["O", "TO", "a", "b", "c"].includes(code);
    return { earned, isFullCorrect };
  }

  const isCor = ans.is_correct === true || String(ans.is_correct).toLowerCase() === "true";
  if (isCor) {
    return { earned: subScore, isFullCorrect: true };
  }

  const rawEarned = parseFloat(ans.earned_score) || 0;
  if (rawEarned > 0) {
    const oldBase = parseFloat(rawItemAssignedScore) || 100 / 30;
    if (Math.abs(rawEarned - oldBase) < 0.08 || Math.abs(rawEarned - subScore) < 0.08) {
      return { earned: subScore, isFullCorrect: true };
    }
    const ratio = oldBase > 0 ? Math.min(1, rawEarned / oldBase) : 0;
    const earned = Math.round((subScore * ratio + Number.EPSILON) * 1000) / 1000;
    return { earned, isFullCorrect: ratio >= 0.99 };
  }

  return { earned: 0, isFullCorrect: false };
}

function resolveAdmissionStandardName(subTitle?: string, title?: string, majorGrade?: string): string {
  const combined = [subTitle, title, majorGrade].filter(Boolean).join(" ");
  const midMatch =
    combined.match(/중(?:등|학교)?\s*([1-3])\s*[-_]\s*([1-2])/) ||
    combined.match(/\bM\s*([1-3])\s*[-_]\s*([1-2])/i);
  if (midMatch) {
    return `${parseInt(midMatch[1], 10) + 6}-${midMatch[2]}`;
  }
  if (/중(?:등|학교|[1-3])/.test(combined)) {
    const tag =
      (subTitle || "").match(/([1-3])\s*[-_]\s*([1-2])/) ||
      (title || "").match(/([1-3])\s*[-_]\s*([1-2])/);
    if (tag) {
      return `${parseInt(tag[1], 10) + 6}-${tag[2]}`;
    }
  }
  const matchTag = (subTitle || "").match(/\d+-\d+/) || (title || "").match(/\d+-\d+/);
  if (matchTag) {
    const rawTag = matchTag[0];
    if (rawTag === "1-1" && !/초(?:등|학교)?\s*1/.test(combined)) {
      return "7-1";
    }
    return rawTag;
  }
  return "";
}

function buildStandardCandidateList(standardName: string): string[] {
  const raw = String(standardName || "").trim();
  const list: string[] = [];
  const pushUnique = (v: string) => {
    const t = String(v || "").trim();
    if (t && !list.includes(t)) list.push(t);
  };

  const midMatch =
    raw.match(/중(?:등|학교)?\s*([1-3])\s*[-_]\s*([1-2])/) ||
    raw.match(/\bM\s*([1-3])\s*[-_]\s*([1-2])/i);
  if (midMatch) {
    const mapped = `${parseInt(midMatch[1], 10) + 6}-${midMatch[2]}`;
    pushUnique(mapped);
    pushUnique(`${midMatch[1]}-${midMatch[2]}`);
    pushUnique(raw);
  }

  const matchTag = raw.match(/\d+-\d+/);
  const coreTag = matchTag ? matchTag[0] : raw;
  pushUnique(raw);
  pushUnique(coreTag);

  if (coreTag === "1-1") {
    pushUnique("7-1");
    pushUnique("중1-1");
    pushUnique("중등 1-1");
    pushUnique("2-2");
  } else if (coreTag === "7-1") {
    pushUnique("1-1");
    pushUnique("중1-1");
    pushUnique("중등 1-1");
  } else if (coreTag === "1-2") {
    pushUnique("7-2");
    pushUnique("7-1");
    pushUnique("2-2");
  } else if (coreTag === "2-1") {
    pushUnique("8-1");
    pushUnique("2-2");
  }

  return list;
}

function pickRowsByStandardCandidates(rows: any[], candidates: string[]): any[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  for (const cand of candidates) {
    const exact = rows.filter(
      (r: any) => String(r.standard_name ?? r.standard ?? "").trim() === cand
    );
    if (exact.length > 0) return exact;
  }
  for (const cand of candidates) {
    const partial = rows.filter((r: any) =>
      String(r.standard_name ?? r.standard ?? "").includes(cand)
    );
    if (partial.length > 0) return partial;
  }
  return [];
}

function pickSingleByStandardCandidates(rows: any[], candidates: string[]): any {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  for (const cand of candidates) {
    const exact = rows.find(
      (r: any) => String(r.standard_name ?? r.standard ?? "").trim() === cand
    );
    if (exact) return exact;
  }
  for (const cand of candidates) {
    const partial = rows.find((r: any) =>
      String(r.standard_name ?? r.standard ?? "").includes(cand)
    );
    if (partial) return partial;
  }
  return null;
}

async function loadAdmissionStandardData(supabaseClient: any, standardName: string) {
  const rawStd = String(standardName || "").trim();
  const candidates = buildStandardCandidateList(rawStd);
  const primaryTag = candidates[0] || "7-1";

  let rawMetaRows: any[] = [];
  let rawBaselineRow: any = null;

  // 1. 서버 액션(Service Role Key) 우선 시도 (RLS 우회)
  try {
    const admMod: any = await import("@/app/actions/admission").catch(() => null);
    if (admMod && typeof admMod.fetchAdmissionStandardDataAction === "function") {
      const serverRes = await admMod.fetchAdmissionStandardDataAction(rawStd);
      if (serverRes && serverRes.success && Array.isArray(serverRes.metaRows) && serverRes.metaRows.length > 0) {
        rawMetaRows = serverRes.metaRows;
        rawBaselineRow = serverRes.baselineRow || null;
      }
    }
  } catch (e) {}

  // 2. 클라이언트 쿼리 (admission_standard_meta_2610 -> admission_standard_meta)
  if ((!rawMetaRows || rawMetaRows.length === 0) && supabaseClient) {
    try {
      const { data: mAll2610 } = await supabaseClient
        .from("admission_standard_meta_2610")
        .select("*");
      if (Array.isArray(mAll2610) && mAll2610.length > 0) {
        rawMetaRows = pickRowsByStandardCandidates(mAll2610, candidates);
      }
      if (!rawMetaRows || rawMetaRows.length === 0) {
        const { data: mLegacy } = await supabaseClient
          .from("admission_standard_meta")
          .select("*");
        if (Array.isArray(mLegacy) && mLegacy.length > 0) {
          rawMetaRows = pickRowsByStandardCandidates(mLegacy, candidates);
        }
      }
    } catch (e) {}

    try {
      if (!rawBaselineRow) {
        const { data: bAll2610 } = await supabaseClient
          .from("admission_standard_baseline_2610")
          .select("*");
        if (Array.isArray(bAll2610) && bAll2610.length > 0) {
          rawBaselineRow = pickSingleByStandardCandidates(bAll2610, candidates);
        }
      }
    } catch (e) {}
  }

  // 3. 내장 2610 기준표 폴백 (RLS 차단 또는 중1-1 -> 7-1 매핑 보장)
  if (!rawMetaRows || rawMetaRows.length === 0) {
    rawMetaRows = pickRowsByStandardCandidates(FALLBACK_META_2610_INLINE, candidates);
  }
  if (!rawMetaRows || rawMetaRows.length === 0) {
    const fallbackStd = rawStd.includes("1-1") || rawStd.includes("중") ? "7-1" : "4-2";
    rawMetaRows = FALLBACK_META_2610_INLINE.filter((r) => r.standard_name === fallbackStd);
  }

  const normalizedMeta = (rawMetaRows || [])
    .map((r: any, idx: number) => _normalizeMetaRowStd(r, idx + 1))
    .sort((a: any, b: any) => a.question_number - b.question_number);

  const defaultScorePerQ = normalizedMeta.length > 0 ? 100 / normalizedMeta.length : 100 / 30;
  normalizedMeta.forEach((m: any) => {
    if (!m.assigned_score || m.assigned_score <= 0) {
      m.assigned_score = defaultScorePerQ;
    }
  });

  const mData: { [qNum: number]: any } = {};
  const metaScores: { [qNum: number]: number } = {};
  normalizedMeta.forEach((m: any, idx: number) => {
    const qn = m.question_number || idx + 1;
    mData[qn] = m;
    metaScores[qn] = m.assigned_score;
  });

  const rBase = _buildBaselineStd(normalizedMeta, rawBaselineRow);

  return {
    meta: normalizedMeta,
    mData,
    metaScores,
    baselineRow: rawBaselineRow,
    rBase,
    resolvedStandardName: primaryTag,
  };
}

// 대문항(그룹) 기준 균등 배점 + 서브문항((1),(2) 등) 분할 배점 및 TO/RO 부분점수(score_ratio) 계산 유틸리티

/**
 * 소수점 첫째 자리까지 반올림 (예: 97.5 -> 97.5, 100.0 -> 100)
 */

const parseLeadingSubMarkerInline = (rem: string): number => {
  if (!rem) return 0;
  const s = rem.trim();
  const mParenNum = s.match(/^\(\s*(\d+)\s*\)/);
  if (mParenNum) return parseInt(mParenNum[1], 10) || 0;
  const mCircle = s.match(/^([①②③④⑤⑥⑦⑧⑨⑩])/);
  if (mCircle) return "①②③④⑤⑥⑦⑧⑨⑩".indexOf(mCircle[1]) + 1;
  const mKor = s.match(/^\(\s*([가나다라마바사아자차카타파하])\s*\)/);
  if (mKor) return "가나다라마바사아자차카타파하".indexOf(mKor[1]) + 1;
  const mBracket = s.match(/^\[\s*(\d+)\s*\]/);
  if (mBracket) return parseInt(mBracket[1], 10) || 0;
  return 0;
};

const extractStandaloneSubMarkerInline = (rawText: string): number => {
  if (!rawText) return 0;
  const clean = String(rawText)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .trim();
  const direct = parseLeadingSubMarkerInline(clean);
  if (direct > 0) return direct;
  const mAfterPrompt = clean.match(
    /(?:\n|(?:답하세요|답하시오|구하세요|구하시오|고르세요|고르시오|쓰세요|쓰시오|나타내시오|나타내세요)[\.\:\s]*)\s*(?:\(\s*(\d+)\s*\)|([①②③④⑤⑥⑦⑧⑨⑩])|\(\s*([가나다라마바사아자차카타파하])\s*\))/
  );
  if (mAfterPrompt) {
    if (mAfterPrompt[1]) return parseInt(mAfterPrompt[1], 10) || 0;
    if (mAfterPrompt[2]) return "①②③④⑤⑥⑦⑧⑨⑩".indexOf(mAfterPrompt[2]) + 1;
    if (mAfterPrompt[3]) return "가나다라마바사아자차카타파하".indexOf(mAfterPrompt[3]) + 1;
  }
  return 0;
};

const compareSubQuestionsInline = (a: any, b: any): number => {
  if (!a || !b) return 0;
  const idA = String(a.question_id || "").trim();
  const idB = String(b.question_id || "").trim();
  const parentA = String(a.parent_question_id || "").trim();
  const parentB = String(b.parent_question_id || "").trim();
  if (idA && parentB && idA === parentB && idA !== idB) return -1;
  if (idB && parentA && idB === parentA && idA !== idB) return 1;

  const cleanA = String(a.question || a.text_question || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .trim();
  const cleanB = String(b.question || b.text_question || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .trim();

  let k = 0;
  while (k < cleanA.length && k < cleanB.length && cleanA[k] === cleanB[k]) k++;
  while (k > 0 && /[\(\[\{0-9가-하①-⑩\s]/.test(cleanA[k - 1])) k--;

  const markerA = parseLeadingSubMarkerInline(cleanA.slice(k).trim()) || extractStandaloneSubMarkerInline(cleanA);
  const markerB = parseLeadingSubMarkerInline(cleanB.slice(k).trim()) || extractStandaloneSubMarkerInline(cleanB);
  if (markerA > 0 && markerB > 0 && markerA !== markerB) {
    return markerA - markerB;
  }

  const subA = parseInt(String(a.sub_num ?? "0"), 10) || 0;
  const subB = parseInt(String(b.sub_num ?? "0"), 10) || 0;
  if (subA > 0 && subB > 0 && subA !== subB) {
    return subA - subB;
  }

  const pageA = parseInt(String(a.page_number || a.final_printed_page || a.detected_page_num || "0").replace(/[^0-9]/g, ""), 10) || 0;
  const pageB = parseInt(String(b.page_number || b.final_printed_page || b.detected_page_num || "0").replace(/[^0-9]/g, ""), 10) || 0;
  if (pageA > 0 && pageB > 0 && pageA !== pageB) {
    return pageA - pageB;
  }

  const parseNum = (numStr: any) => {
    if (!numStr) return { main: 99999, dash: 0, paren: 0, orig: "" };
    const s = String(numStr).trim();
    const mMain = s.match(/^(\d+)/);
    if (!mMain) return { main: 99999, dash: 0, paren: 0, orig: s };
    const main = parseInt(mMain[1], 10);
    const noParen = s.replace(/\(\d+\)/g, "");
    const mDash = noParen.match(/-(\d+)/);
    const dash = mDash ? parseInt(mDash[1], 10) : 0;
    const mParen = s.match(/\((\d+)\)/);
    const paren = mParen ? parseInt(mParen[1], 10) : 0;
    return { main, dash, paren, orig: s };
  };
  const qA = parseNum(a.question_number);
  const qB = parseNum(b.question_number);
  if (qA.main !== qB.main) return qA.main - qB.main;
  if (qA.dash !== qB.dash) return qA.dash - qB.dash;
  if (qA.paren !== qB.paren) return qA.paren - qB.paren;
  if (qA.orig !== qB.orig) return qA.orig.localeCompare(qB.orig, "ko", { numeric: true });
  return 0;
};

function roundScore(val: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 10) / 10;
}

/**
 * 채점 기호(O, TO, RO, X, TX 등)와 문항 배점(assignedScore), 마스터 채점 기준(metaMap)을 바탕으로
 * 획득 점수(newEarned), 정답 여부(isCorrectEq), 적용 비율(ratio)을 계산합니다.
 */
function calcScoreRatio(
  code: string | null | undefined,
  assignedScore: number,
  metaMap?: Record<string, any>,
  isAdmission: boolean = false
): { newEarned: number; isCorrectEq: boolean; ratio: number } {
  if (!code) return { newEarned: 0, isCorrectEq: false, ratio: 0 };
  const c = String(code).trim();
  if (!c) return { newEarned: 0, isCorrectEq: false, ratio: 0 };

  const meta = metaMap?.[c];
  let ratio = 0;
  let isCorrectEq = false;

  if (meta) {
    const rawRatio =
      isAdmission && meta.admission_ratio !== undefined && meta.admission_ratio !== null
        ? meta.admission_ratio
        : meta.score_ratio;
    ratio = parseFloat(rawRatio);
    if (isNaN(ratio)) ratio = 0;
    if (ratio > 1) ratio = ratio / 100;

    if (isAdmission) {
      isCorrectEq = ratio > 0;
    } else if (c === "TC") {
      isCorrectEq =
        meta.is_correct === true ||
        String(meta.is_correct).toLowerCase() === "true";
    } else {
      isCorrectEq =
        meta.is_correct === true ||
        String(meta.is_correct).toLowerCase() === "true" ||
        ["O", "TO", "RO", "a", "b", "c"].includes(c);
    }
  } else {
    if (["O", "a", "b", "c"].includes(c)) {
      ratio = 1.0;
      isCorrectEq = true;
    } else if (c === "RO") {
      ratio = 1.0;
      isCorrectEq = true;
    } else if (c === "TO") {
      ratio = 0.8;
      isCorrectEq = true;
    } else if (c === "TC") {
      ratio = 0.0;
      isCorrectEq = false;
    } else if (c === "q") {
      ratio = isAdmission ? 0.0 : 0.5;
      isCorrectEq = false;
    } else {
      ratio = 0.0;
      isCorrectEq = false;
    }
  }

  const base = Number(assignedScore) || 0;
  const newEarned = Math.round((base * ratio + Number.EPSILON) * 1000) / 1000;
  return { newEarned, isCorrectEq, ratio };
}

/**
 * layout_settings에서 userMergedTextQuestions 배열을 안전하게 추출합니다.
 */
function extractMergedQuestionGroups(layoutSettings: any): string[][] {
  if (!layoutSettings) return [];
  let s = layoutSettings;
  if (typeof s === "string") {
    try {
      s = JSON.parse(s);
    } catch {
      return [];
    }
  }
  if (Array.isArray(s?.userMergedTextQuestions)) {
    return s.userMergedTextQuestions
      .filter((arr: any) => Array.isArray(arr) && arr.length > 0)
      .map((arr: any[]) => arr.map((id: any) => String(id)));
  }
  return [];
}

/**
 * 시험 문항 목록(items)과 layout_settings(userMergedTextQuestions)를 기반으로
 * 대문항(그룹)당 배점을 먼저 구한 뒤(예: 20대문항이면 대문항당 5점),
 * 그룹 내 서브문항 개수로 나눈 세부 배점(예: 서브문항 2개면 각 2.5점) 맵을 반환합니다.
 */
function buildExamQuestionScoreMap(
  items: { question_id: any; sort_order?: number; assigned_score?: any }[],
  layoutSettings?: any,
  examType?: string,
  totalQuestionsFallback?: number
): {
  scoreByQuestionId: Map<string, number>;
  groupCount: number;
  groups: { id: string; is_merged_text: boolean; items: any[]; groupScore: number; subScore: number }[];
} {
  const mergedArrays = extractMergedQuestionGroups(layoutSettings);
  const customGroupMap = new Map<string, string>();
  const customGroupSizeMap = new Map<string, number>();

  mergedArrays.forEach((arr, idx) => {
    const gId = `custom_group_${idx}`;
    customGroupSizeMap.set(gId, arr.length);
    arr.forEach((qid) => customGroupMap.set(String(qid), gId));
  });

  const scoreByQuestionId = new Map<string, number>();

  if (!items || items.length === 0) {
    const flatCount = totalQuestionsFallback || 1;
    const extraSubItems = mergedArrays.reduce(
      (acc, arr) => acc + Math.max(0, arr.length - 1),
      0
    );
    const groupCount = Math.max(1, flatCount - extraSubItems);
    const baseGroupScore = 100 / groupCount;

    mergedArrays.forEach((arr) => {
      const subScore = baseGroupScore / (arr.length || 1);
      arr.forEach((qid) => scoreByQuestionId.set(String(qid), subScore));
    });

    return { scoreByQuestionId, groupCount, groups: [] };
  }

  const sortedItems = [...items].sort(
    (a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0)
  );

  const groupMap = new Map<
    string,
    { id: string; is_merged_text: boolean; items: any[]; groupScore: number; subScore: number }
  >();
  const groups: {
    id: string;
    is_merged_text: boolean;
    items: any[];
    groupScore: number;
    subScore: number;
  }[] = [];

  sortedItems.forEach((item, idx) => {
    const qidStr = String(item.question_id);
    const customGId = customGroupMap.get(qidStr);
    const gId = customGId || `single_${qidStr}_${idx}`;

    if (!groupMap.has(gId)) {
      const newG = {
        id: gId,
        is_merged_text: !!customGId,
        items: [] as any[],
        groupScore: 0,
        subScore: 0,
      };
      groupMap.set(gId, newG);
      groups.push(newG);
    }
    groupMap.get(gId)!.items.push(item);
  });

  const groupCount = groups.length || 1;
  const baseGroupScore = 100 / groupCount;
  const isAdmissionExam = Boolean(
    examType && (examType.includes("입학테스트") || examType.includes("진단평가"))
  );

  groups.forEach((g) => {
    const explicitMax = Math.max(
      ...g.items.map((i: any) => parseFloat(i.assigned_score) || 0)
    );
    const groupMaxScore =
      isAdmissionExam && explicitMax > 0 ? explicitMax : baseGroupScore;
    const subScore = groupMaxScore / (g.items.length || 1);

    g.groupScore = groupMaxScore;
    g.subScore = subScore;

    g.items.forEach((item: any) => {
      scoreByQuestionId.set(String(item.question_id), subScore);
    });
  });

  return { scoreByQuestionId, groupCount, groups };
}

interface GradeButtonProps {
  code: string;
  ansId: string;
  currentCode: string;
  qId: string;
  tqId: number;
  title: string;
  onClick: (ansId: string, code: string, qId: string, tqId: number) => void;
}

const GradeButton = memo(({ code, ansId, currentCode, qId, tqId, title, onClick }: GradeButtonProps) => {
  let bgClass = "bg-[#f8fafc] text-[#94a3b8] hover:bg-[#e2e8f0] hover:text-[#64748b] border border-slate-200";
  let checkedClass = "transform scale-105 text-white shadow-md border-transparent";
  
  if (code === 'O') checkedClass += " bg-[#10b981]";
  else if (code === 'RO') checkedClass += " bg-[#3b82f6]";
  else if (code === 'TO') checkedClass += " bg-[#14b8a6]";
  else if (code === 'TC') checkedClass += " bg-[#8b5cf6]";
  else if (code === 'X') checkedClass += " bg-[#ef4444]";
  else if (code === 'TX') checkedClass += " bg-[#f97316]";
  else if (code === '☆') checkedClass += " bg-[#f59e0b]";
  else if (code === 'B') checkedClass += " bg-[#64748b]";
  else checkedClass += " bg-[#0ea5e9]";

  const isChecked = currentCode === code;

  return (
    <button 
      onClick={() => onClick(ansId, code, qId, tqId)} 
      title={title}
      className={`flex justify-center items-center rounded-md text-[12px] font-bold h-8 transition-all ${isChecked ? checkedClass : bgClass}`}
    >
      {code}
    </button>
  );
});
GradeButton.displayName = "GradeButton";


function ReviewContent() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const assignmentId = searchParams.get("assignment_id") || searchParams.get("id");
  const homeworkId = searchParams.get("homework_id");
  const studentIdParam = searchParams.get("student_id");

  const isHomeworkMode = !!homeworkId;

  const [headerInfo, setHeaderInfo] = useState({ title: "📝 상세 채점표", subtitle: "데이터 불러오는 중...", type: "" });
  const [resultData, setResultData] = useState<any[]>([]);
  const [pendingUpdates, setPendingUpdates] = useState<{ [key: string]: any }>({});
  const [gradingCodeMeta, setGradingCodeMeta] = useState<any>({});
  const [wrongLogByAnswerId, setWrongLogByAnswerId] = useState<{ [key: string]: any[] }>({});
  
  const [isSaving, setIsSaving] = useState(false);
  const [showReportBtn, setShowReportBtn] = useState(false);
  const [totalScore, setTotalScore] = useState<number | "-">(0);
  const [isGeneratingReport, setIsGeneratingReport] = useState(false);
  const [isDeletingReport, setIsDeletingReport] = useState(false);
  
  const [canCreateReport, setCanCreateReport] = useState(false);
  const [canViewReport, setCanViewReport] = useState(false);

  const [modalQ, setModalQ] = useState<any>(null);
  const [modalWrongLog, setModalWrongLog] = useState<any[] | null>(null);

  const [contextIds, setContextIds] = useState({ studentId: "", examPaperId: "", standardName: "" });
  const [assignmentStatus, setAssignmentStatus] = useState<string>("");

  const mathJaxRef = useRef(false);

  useEffect(() => {
    const checkReportAuth = async () => {
      const role = localStorage.getItem("logica_instructor_role") || "";
      const pos = localStorage.getItem("logica_instructor_position") || "";
      const tId = localStorage.getItem("logica_tenant_id") || "";
      const isTeacherViewMode = role === 'TEACHER';
      const isSuperAdmin = role === 'SUPER_ADMIN' || (!isTeacherViewMode && pos.includes('최고관리자'));
      const isPrincipal = !isTeacherViewMode && (role === 'ADMIN' || (pos.includes('원장') && !pos.includes('부원장')));

      if (isSuperAdmin) {
        setCanCreateReport(true);
        setCanViewReport(true);
        return;
      }

      if (role && tId) {
        const { data } = await supabase
          .from('tenant_role_permissions')
          .select('allowed_menus')
          .eq('tenant_id', tId)
          .eq('role_name', role)
          .maybeSingle();

        if (!data && isPrincipal) {
          setCanCreateReport(true);
          setCanViewReport(true);
          return;
        }

        const menus: string[] = Array.isArray(data?.allowed_menus) ? data.allowed_menus : [];
        const hasLegacyBoth =
          menus.includes("action_manage_admission_report") &&
          !menus.includes("action_create_admission_report") &&
          !menus.includes("action_view_admission_report");

        if (menus.includes("ALL") || menus.includes("action_create_admission_report") || hasLegacyBoth) {
          setCanCreateReport(true);
        }
        if (menus.includes("ALL") || menus.includes("action_view_admission_report") || hasLegacyBoth) {
          setCanViewReport(true);
        }
      }
    };
    checkReportAuth();
  }, []);

  useEffect(() => {
    loadMathJax();
    if (isHomeworkMode) {
      loadHomeworkResults();
    } else if (assignmentId) {
      loadExamResults();
    } else {
      alert("잘못된 접근입니다.");
      router.back();
    }
  }, [assignmentId, homeworkId, studentIdParam]);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (typeof window !== "undefined" && (window as any).MathJax && (window as any).MathJax.typesetPromise) {
        (window as any).MathJax.typesetPromise().catch(() => {});
      }
    }, 100);
    return () => clearTimeout(timer);
  }, [resultData, modalQ, modalWrongLog, pendingUpdates]);

  useEffect(() => {
    if (isHomeworkMode) {
      setTotalScore("-");
      return;
    }
    let tempTotal = 0;
    resultData.forEach((g: any) => {
      g.items.forEach((row: any) => {
        const ansId = row.answer.answer_id;
        let currentScore = row.answer.earned_score || 0;
        if (pendingUpdates[ansId] !== undefined) currentScore = pendingUpdates[ansId].earned_score;
        tempTotal += currentScore;
      });
    });
    setTotalScore(roundScore(tempTotal));
  }, [resultData, pendingUpdates, isHomeworkMode]);

  const loadMathJax = () => {
    if (!document.getElementById("MathJax-script") && !mathJaxRef.current) {
      mathJaxRef.current = true;
      (window as any).MathJax = {
        tex: { inlineMath: [["$", "$"], ["\\(", "\\)"]], displayMath: [["$$", "$$"], ["\\[", "\\]"]], processEscapes: true },
        chtml: { displayAlign: 'left', displayIndent: '0em' },
        svg: { fontCache: 'global' }
      };
      const script = document.createElement("script");
      script.id = "MathJax-script";
      script.src = "https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js";
      script.async = true;
      document.head.appendChild(script);
    }
  };

  const formatMathTextForWeb = (text: string) => {
    if (!text) return "";
    let t = String(text).replace(/</g, ' &lt; ').replace(/>/g, ' &gt; ');
    t = t.replace(/\\bigcirc/g, '\\circ').replace(/\^{?[○◯]}?/g, '^{\\circ}').replace(/([0-9]+)\s*[○◯]/g, '$1^{\\circ}');
    return t; 
  };

  const parseWrongLog = (raw: any) => {
    if (!raw) return [];
    let log = raw;
    if (typeof log === 'string') { try { log = JSON.parse(log); } catch (e) { return []; } }
    return Array.isArray(log) ? log : [];
  };

  const getCleanUrl = (url: string) => {
    if (!url || url === 'null') return '';
    let validUrl = url;
    if (typeof validUrl === 'string' && validUrl.trim().startsWith('[')) { try { validUrl = JSON.parse(validUrl)[0]; } catch(e) {} }
    if (validUrl && validUrl !== 'null' && !validUrl.startsWith('http') && !validUrl.startsWith('data:image')) { 
      validUrl = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/question_images/${validUrl}`; 
    }
    return validUrl;
  };

  const loadHomeworkResults = async () => {
    try {
      const { data: gcData } = await supabase.from('master_grading_code').select('code, description, is_correct, score_ratio, admission_ratio');
      const meta: any = {};
      gcData?.forEach(row => { if (row.code) meta[row.code] = row; });
      setGradingCodeMeta(meta);

      const { data: hwData, error: hwErr } = await supabase.from('homework_assignment')
        .select('*, textbook(title), student_homework_result(*)').eq('homework_id', homeworkId).single();
      if (hwErr) throw hwErr;

      let hwResult = null;
      if (studentIdParam) hwResult = (hwData.student_homework_result || []).find((r: any) => String(r.student_id) === String(studentIdParam)) || null;
      if (!hwResult) hwResult = hwData.student_homework_result?.[0] || null;
      if (!hwResult) throw new Error("학생 결과 데이터가 없습니다.");

      const sId = hwResult.student_id;
      setContextIds(prev => ({ ...prev, studentId: sId }));

      const title = hwData.homework_title || '교재 과제';
      const { data: stData } = await supabase.from('student').select('name').eq('student_id', sId).single();
      const studentName = Array.isArray(stData) ? stData[0]?.name : stData?.name || '학생';

      setHeaderInfo({ title: `📝 ${title} 채점표`, subtitle: `대상: ${studentName} 학생 | 교재명: ${hwData.textbook?.title || '교재'}`, type: '과제' });
      setShowReportBtn(false);

      let tqIds: number[] = [];
      if (hwData.target_questions) {
        try { tqIds = (typeof hwData.target_questions === 'string' ? JSON.parse(hwData.target_questions) : hwData.target_questions).map(Number); } catch(e){}
      }
      if (tqIds.length === 0) throw new Error("과제 문항이 없습니다.");
      
      const chunkSize = 150;
      let tqData: any[] = [];
      for (let i = 0; i < tqIds.length; i += chunkSize) {
        const chunk = tqIds.slice(i, i + chunkSize);
        const { data, error } = await supabase.from('textbook_question').select('*, question_db(*)').in('tq_id', chunk);
        if (error) throw error;
        if (data) tqData = [...tqData, ...data];
      }

      const { data: existingAnswers, error: ansErr } = await supabase.from('student_homework_answer').select('*').eq('homework_id', homeworkId).eq('student_id', sId);
      if (ansErr) throw ansErr;
      let answers = existingAnswers || [];

      const dedupMap = new Map();
      answers.forEach((a: any) => {
        const key = String(a.tq_id);
        const existing = dedupMap.get(key);
        if (shouldPreferAnswerCandidate(existing, a, meta)) {
          dedupMap.set(key, a);
        }
      });
      answers = Array.from(dedupMap.values());

      const groupMap = new Map(); const groups: any[] = [];
      tqData.sort((a: any, b: any) => tqIds.indexOf(a.tq_id) - tqIds.indexOf(b.tq_id)); 

      const initialPending: any = {};
      const newWrongLogMap: any = {};

      tqData.forEach((tq: any, idx: number) => {
        const q = tq.question_db || {};
        q.question = tq.question || q.question; q.answer = tq.answer || q.answer; q.image_url = q.image_url || null;
        const ans = answers.find((a: any) => String(a.tq_id) === String(tq.tq_id)) || {};
        if (ans.hw_answer_id) ans.answer_id = ans.hw_answer_id;
        if (!ans.answer_id) ans.answer_id = 'temp_hw_' + tq.tq_id;

        const wLog = parseWrongLog(ans.wrong_attempts_log);
        if (wLog.length > 0) newWrongLogMap[ans.answer_id] = wLog;

        const qNum = String(tq.question_number || tq.tq_id);
        const gId = tq.parent_tq_id ? `group_parent_${tq.parent_tq_id}` : `group_q_${qNum}`;

        if (!groupMap.has(gId)) { const newG = { id: gId, sort_order: idx, items: [] }; groupMap.set(gId, newG); groups.push(newG); }
        groupMap.get(gId).items.push({ sort_order: idx, assigned_score: 0, question: q, answer: ans, question_id: q.question_id, tq_id: tq.tq_id });
      });

      const baseScore = 100 / (groups.length || 1);

      groups.forEach((g: any) => {
        g.sort_order = Math.min(...g.items.map((i: any) => i.sort_order));
        const subScore = baseScore / (g.items.length || 1);
        
        g.items.forEach((i: any) => {
          i.assigned_score = subScore;
          if (i.answer?.grading_code) {
            const dbEarnedScore = parseFloat(i.answer.earned_score) || 0;
            const dbIsCorrect = i.answer.is_correct === true || String(i.answer.is_correct).toLowerCase() === 'true';
            
            const { newEarned, isCorrectEq } = calcScoreRatio(i.answer.grading_code, subScore, meta, false);
            i.answer.earned_score = newEarned;
            
            if (Math.abs(dbEarnedScore - newEarned) > 0.01 || dbIsCorrect !== isCorrectEq) {
              initialPending[i.answer.answer_id] = { grading_code: i.answer.grading_code, is_correct: isCorrectEq, earned_score: newEarned, question_id: i.question_id, tq_id: i.tq_id };
            }
          }
        });
      });
      groups.sort((a, b) => a.sort_order - b.sort_order);

      setWrongLogByAnswerId(newWrongLogMap);
      setResultData(groups);
      setPendingUpdates(initialPending);
    } catch (e: any) { alert(`과제 데이터 로드 실패: ${e.message}`); }
  };

  const loadExamResults = async () => {
    try {
      const { data: gcData } = await supabase.from('master_grading_code').select('code, description, is_correct, score_ratio, admission_ratio');
      const meta: any = {}; gcData?.forEach(row => { if (row.code) meta[row.code] = row; });
      setGradingCodeMeta(meta);

      const { data: aData, error: aErr } = await supabase.from('exam_assignment').select('*, exam_master(title, sub_title, exam_type, layout_settings), student(name)').eq('assignment_id', assignmentId).single();
      if (aErr) throw aErr;

      const epId = aData.exam_id || aData.exam_paper_id;
      if (!epId) throw new Error("시험지 ID를 찾을 수 없습니다.");
      
      const sId = aData.student_id;
      const exMaster = Array.isArray(aData.exam_master) ? aData.exam_master[0] : aData.exam_master;
      const exType = exMaster?.exam_type || '';
      const exTitle = exMaster?.title || '문제지';
      const isAdm = isAdmissionExamType(exType);
      const stdName = isAdm
        ? resolveAdmissionStandardName(exMaster?.sub_title, exTitle, exMaster?.major_grade)
        : ((exMaster?.sub_title || '').match(/\d+-\d+/)?.[0] || exTitle.match(/\d+-\d+/)?.[0] || '');
      
      setContextIds({ studentId: sId, examPaperId: epId, standardName: stdName });
      setAssignmentStatus(String(aData.status || ''));

      const studentName = Array.isArray(aData.student) ? aData.student[0]?.name : aData.student?.name;
      setHeaderInfo({
        title: `📝 ${exTitle} 채점표`,
        subtitle: isAdm
          ? `대상: ${studentName} 학생 | 유형: ${exType} [평가기준: ${stdName || '미지정'}]`
          : `대상: ${studentName} 학생 | 유형: ${exType || '평가'}`,
        type: exType,
      });

      if (isAdm) {
        const { data: repCheck } = await supabase.from('admission_test_report').select('report_id').eq('assignment_id', parseInt(assignmentId as string)).maybeSingle();
        setShowReportBtn(!!repCheck); 
      } else {
        setShowReportBtn(false);
      }

      const { data: rawItems, error: iErr } = await supabase.from('exam_item').select('*').eq('exam_id', epId).order('sort_order');
      if (iErr) throw iErr;

      const { uniqueItems: items, hadDuplicates } = dedupeExamItems(rawItems || []);
      if (hadDuplicates && epId) {
        void sanitizeExamItemsAction(String(epId));
      }

      const qIds = items.map(i => i.question_id);
      const qMapFetched = await fetchQuestionsWithFallback(supabase, qIds);

      let { data: existingAnswers } = await supabase.from('student_answer').select('*').eq('exam_assignment_id', assignmentId).eq('student_id', sId);
      let answers = existingAnswers || [];

      const dedupMap = new Map();
      answers.forEach((a: any) => {
        const key = String(a.question_id);
        const existing = dedupMap.get(key);
        if (shouldPreferAnswerCandidate(existing, a, meta)) {
          dedupMap.set(key, a);
        }
      });
      answers = Array.from(dedupMap.values());

      const userMergedTextQuestions = extractMergedQuestionGroups(exMaster?.layout_settings);
      const customGroupMap = new Map<string, string>();
      userMergedTextQuestions.forEach((arr, idx) => {
        const gId = `custom_group_${idx}`;
        arr.forEach(qid => customGroupMap.set(normalizeExamQuestionId(qid), gId));
      });

      const groupMap = new Map(); const groups: any[] = [];
      const newWrongLogMap: any = {};
      const initialPending: any = {};

      items.forEach((item, idx) => {
        const normQId = normalizeExamQuestionId(item.question_id);
        const q = resolveQuestionOrPlaceholder(qMapFetched, normQId, idx + 1);
        const ans = answers.find((a:any) => normalizeExamQuestionId(a.question_id) === normQId) || {};
        if (!ans.answer_id) ans.answer_id = 'temp_ex_' + normQId;

        const wLog = parseWrongLog(ans.wrong_attempts_log);
        if (wLog.length > 0) newWrongLogMap[ans.answer_id] = wLog;

        let gId = customGroupMap.get(normQId) || '';
        if (!gId) {
          if (isAdm) {
            const parentId = q.parent_question_id || q.parent_tq_id;
            if (parentId && String(parentId) !== 'null' && String(parentId).trim() !== '') {
              gId = `group_parent_${parentId}`;
            } else {
              const bookKey = String(q.source_book_name || q.book_name || q.pdf_source || '').trim();
              const pageKey = String(q.page_number || q.final_printed_page || q.detected_page_num || '').trim();
              const baseNum = String(q.question_number || '').match(/\d+/) ? String(q.question_number).match(/\d+/)?.[0] : '';
              if ((bookKey || pageKey) && baseNum) {
                gId = `group_q_${bookKey}_${pageKey}_${baseNum}`;
              } else {
                gId = `single_q_${normQId}_${idx}`;
              }
            }
          } else {
            gId = `single_q_${normQId}_${idx}`;
          }
        }

        if (!groupMap.has(gId)) { const newG = { id: gId, sort_order: item.sort_order, items: [] }; groupMap.set(gId, newG); groups.push(newG); }
        groupMap.get(gId).items.push({ sort_order: item.sort_order, assigned_score: item.assigned_score, question: q, answer: ans, question_id: normQId, tq_id: q.tq_id });
      });

      const baseScorePerQuestion = 100 / (groups.length || 1);
      let metaScores: any = {};
      if (isAdm && stdName) {
        const stdRes = await loadAdmissionStandardData(supabase, stdName);
        metaScores = stdRes.metaScores || {};
      }

      groups.forEach((g: any) => {
        g.sort_order = Math.min(...g.items.map((i:any) => i.sort_order));
      });
      groups.sort((a, b) => a.sort_order - b.sort_order);

      groups.forEach((g: any, index: number) => {
        if (g.items && g.items.length > 1) {
          g.items.sort((a: any, b: any) => compareSubQuestionsInline(a.question, b.question));
        }

        const qNumStr = String(g.items[0]?.question?.question_number || '');
        const match = qNumStr.match(/\d+/);
        const parsedQNum = match ? parseInt(match[0], 10) : (index + 1);
        const logicalQNum = metaScores[index + 1] !== undefined ? (index + 1) : parsedQNum;
        
        const explicitAssignedMax = Math.max(...g.items.map((i:any) => parseFloat(i.assigned_score) || 0));
        let maxScore = isAdm
          ? (metaScores[logicalQNum] !== undefined
              ? parseFloat(metaScores[logicalQNum])
              : explicitAssignedMax)
          : (explicitAssignedMax > 0 ? explicitAssignedMax : baseScorePerQuestion);

        if (!maxScore || isNaN(maxScore) || maxScore === 0) {
          maxScore = baseScorePerQuestion;
        }
        const subScore = maxScore / (g.items.length || 1);

        g.items.forEach((i: any) => {
          i.assigned_score = subScore;
          if (i.answer?.grading_code) {
            const dbEarnedScore = parseFloat(i.answer.earned_score) || 0;
            const dbIsCorrect = i.answer.is_correct === true || String(i.answer.is_correct).toLowerCase() === 'true';
            
            const { newEarned, isCorrectEq } = calcScoreRatio(i.answer.grading_code, subScore, meta, isAdm);
            i.answer.earned_score = newEarned; 

            if (Math.abs(dbEarnedScore - newEarned) > 0.01 || dbIsCorrect !== isCorrectEq) {
              initialPending[i.answer.answer_id] = { grading_code: i.answer.grading_code, is_correct: isCorrectEq, earned_score: newEarned, question_id: i.question_id, tq_id: i.tq_id };
            }
          }
        });
      });
      groups.sort((a, b) => a.sort_order - b.sort_order);

      setWrongLogByAnswerId(newWrongLogMap);
      setResultData(groups);
      setPendingUpdates(initialPending);

    } catch (error: any) { alert(`시험 데이터 로드 실패: ${error.message}`); }
  };

  const handleGradeClick = React.useCallback((ansId: string, code: string, qId: string, tqId: number) => {
    updateGradingCodeLocally(ansId, code, qId, tqId);
  }, [resultData, gradingCodeMeta, headerInfo.type]);

  const updateGradingCodeLocally = (answerId: string, code: string, questionId: string, tqId: number) => {
    let foundRow = null;
    for (const g of resultData) {
      const f = g.items.find((r:any) => String(r.answer.answer_id) === String(answerId));
      if (f) { foundRow = f; break; }
    }
    if (!foundRow) return;

    const isAdm = isAdmissionExamType(headerInfo.type);
    const { newEarned, isCorrectEq } = calcScoreRatio(code, foundRow.assigned_score, gradingCodeMeta, isAdm);
    
    setPendingUpdates(prev => ({
      ...prev,
      [answerId]: { grading_code: code, is_correct: isCorrectEq, earned_score: newEarned, question_id: questionId, tq_id: tqId }
    }));
  };

  const markAll = (targetCode: string) => {
    if (!confirm(`모든 문항을 일괄적으로 '${targetCode}' 처리하시겠습니까?`)) return;
    const newPending = { ...pendingUpdates };
    const isAdm = isAdmissionExamType(headerInfo.type);

    resultData.forEach((g: any) => {
      g.items.forEach((row: any) => {
        const ansId = row.answer.answer_id;
        const { newEarned, isCorrectEq } = calcScoreRatio(targetCode, row.assigned_score, gradingCodeMeta, isAdm);
        newPending[ansId] = { grading_code: targetCode, is_correct: isCorrectEq, earned_score: newEarned, question_id: row.question_id, tq_id: row.tq_id };
      });
    });
    setPendingUpdates(newPending);
  };

  const saveOnlyGrades = async () => {
    const updateKeys = Object.keys(pendingUpdates);
    if (updateKeys.length === 0) return alert("채점된 내용이 없습니다.");
    if (!confirm(`채점 결과를 저장하고, 틀린 문제를 오답노트로 연동하시겠습니까?`)) return;

    setIsSaving(true);
    try {
      if (isHomeworkMode) {
        const ansInserts: any[] = [];
        const ansUpdates: any[] = [];
        
        for (const ansId of updateKeys) {
          const data = pendingUpdates[ansId];
          const payload = { 
            grading_code: data.grading_code, 
            is_correct: data.is_correct || false, 
            earned_score: Number(data.earned_score) || 0 
          };
          if (ansId.startsWith('temp_')) {
            ansInserts.push({ ...payload, homework_id: parseInt(homeworkId as string), student_id: contextIds.studentId, tq_id: data.tq_id });
          } else {
            ansUpdates.push({ hw_answer_id: ansId, homework_id: parseInt(homeworkId as string), student_id: contextIds.studentId, tq_id: data.tq_id, ...payload });
          }
        }

        if (ansInserts.length > 0) {
          const { error: insErr } = await supabase.from('student_homework_answer').insert(ansInserts);
          if (insErr) throw new Error("새 과제 답안 등록 실패: " + insErr.message);
        }
        
        if (ansUpdates.length > 0) {
          const { error: upHwErr } = await supabase.from('student_homework_answer').upsert(ansUpdates, { onConflict: 'hw_answer_id' });
          if (upHwErr) {
            for (const u of ansUpdates) {
              const { error: singleErr } = await supabase.from('student_homework_answer').update({
                grading_code: u.grading_code, is_correct: u.is_correct, earned_score: u.earned_score
              }).eq('hw_answer_id', u.hw_answer_id);
              if (singleErr) throw new Error("과제 답안 수정 실패: " + singleErr.message);
            }
          }
        }
        
        await forceCompleteHomeworkBatchAction({
          items: [{ homeworkId: parseInt(homeworkId as string), studentId: contextIds.studentId }],
          clientTenantId: localStorage.getItem('logica_tenant_id') || undefined,
        });

        const { data: exInc } = await supabase.from('student_incorrect_record').select('record_id, tq_id, question_id').eq('student_id', contextIds.studentId);
        const incInserts: any[] = [];
        const incUpdates: any[] = [];
        const insertedHwKeys = new Set<string>();

        const nowIso = new Date().toISOString();
        updateKeys.forEach(ansId => {
          const data = pendingUpdates[ansId];
          const code = data.grading_code;
          const hadWrong = parseWrongLog(wrongLogByAnswerId[ansId]).length > 0;
          const isFirstTryCorrect = ['O', 'TO', 'RO', 'a', 'b', 'c'].includes(code) && !hadWrong;
          const isResolvedNow = isCompletedGradeCode(code, gradingCodeMeta);
          
          if (data.tq_id) {
            const match = exInc?.find(e => String(e.tq_id) === String(data.tq_id) || (data.question_id && e.question_id && String(e.question_id) === String(data.question_id)));
            const p = { student_id: contextIds.studentId, tq_id: data.tq_id, question_id: data.question_id || null, source_type: '교재과제', status: code, resolved_at: isResolvedNow ? nowIso : null };
            if (match) incUpdates.push({ record_id: match.record_id, ...p });
            else if (!isFirstTryCorrect) {
              const dedupKey = `${data.tq_id}_${data.question_id || ''}`;
              if (!insertedHwKeys.has(dedupKey)) {
                insertedHwKeys.add(dedupKey);
                incInserts.push(p);
              }
            }
          }
        });

        if (incInserts.length > 0) {
          const { error: incErr } = await supabase.from('student_incorrect_record').insert(incInserts);
          if (incErr) throw new Error("오답노트 새로 등록 실패: " + incErr.message);
        }
        if (incUpdates.length > 0) {
          const upPromises = incUpdates.map(u => 
            supabase.from('student_incorrect_record').update({ status: u.status, resolved_at: u.resolved_at }).eq('record_id', u.record_id)
          );
          const results = await Promise.all(upPromises);
          const errs = results.filter(r => r.error);
          if (errs.length > 0) throw new Error("기존 오답노트 수정 실패: " + errs[0].error?.message); 
        }
        
        await loadHomeworkResults();
        alert("🎉 [과제] 채점 내역 저장 및 오답노트 연동이 완료되었습니다!");

      } else {
        const ansInserts: any[] = [];
        const ansUpdates: any[] = [];

        for (const ansId of updateKeys) {
          const data = pendingUpdates[ansId];
          const payload = { 
            grading_code: data.grading_code, 
            is_correct: data.is_correct || false, 
            earned_score: Number(data.earned_score) || 0 
          };
          if (ansId.startsWith('temp_')) {
            ansInserts.push({ ...payload, exam_assignment_id: parseInt(assignmentId as string), student_id: contextIds.studentId, question_id: data.question_id });
          } else {
            ansUpdates.push({ answer_id: ansId, exam_assignment_id: parseInt(assignmentId as string), student_id: contextIds.studentId, question_id: data.question_id, ...payload });
          }
        }

        if (ansInserts.length > 0) {
          const { error: insErr } = await supabase.from('student_answer').insert(ansInserts);
          if (insErr) throw new Error("새 시험 답안 등록 실패: " + insErr.message);
        }

        if (ansUpdates.length > 0) {
          const { error: upAnsErr } = await supabase.from('student_answer').upsert(ansUpdates, { onConflict: 'answer_id' });
          if (upAnsErr) {
            for (const u of ansUpdates) {
              const { error: singleErr } = await supabase.from('student_answer').update({
                grading_code: u.grading_code, is_correct: u.is_correct, earned_score: u.earned_score
              }).eq('answer_id', u.answer_id);
              if (singleErr) throw new Error("시험 답안 갱신 실패: " + singleErr.message);
            }
          }
        }

        const { data: upAns, error: fetchErr } = await supabase.from('student_answer').select('question_id, earned_score, grading_code, is_correct, attempt_number, updated_at').eq('exam_assignment_id', parseInt(assignmentId as string));
        if (fetchErr) throw new Error("총점 재계산용 데이터 조회 실패: " + fetchErr.message);

        const dedupScoreMap = new Map();
        upAns?.forEach((a:any) => {
          const key = String(a.question_id);
          const existing = dedupScoreMap.get(key);
          if (shouldPreferAnswerCandidate(existing, a, gradingCodeMeta)) {
            dedupScoreMap.set(key, a);
          }
        });

        let tempT = 0;
        dedupScoreMap.forEach((a:any) => { tempT += (Number(a.earned_score) || 0); });
        const finalScore = roundScore(tempT);

        const flatExamItems = resultData.reduce((acc: any[], g: any) => acc.concat(g.items || []), []);
        let completedExamItemCnt = 0;
        let incompleteExamItemCnt = 0;
        flatExamItems.forEach((it: any) => {
          const best = dedupScoreMap.get(String(it.question_id));
          if (!best || !best.grading_code) {
            incompleteExamItemCnt++;
          } else if (isCompletedGradeCode(best.grading_code, gradingCodeMeta, best.is_correct)) {
            completedExamItemCnt++;
          } else if (isIncompleteGradeCode(best.grading_code, gradingCodeMeta, best.is_correct)) {
            incompleteExamItemCnt++;
          }
        });
        const allItemsCompleted = flatExamItems.length > 0 && completedExamItemCnt >= flatExamItems.length && incompleteExamItemCnt === 0;
        let nextExamStatus = '채점완료';
        if (allItemsCompleted) {
          nextExamStatus = (assignmentStatus === '채점확정' || assignmentStatus === '최종완료') ? '최종완료' : '채점완료';
        } else if (assignmentStatus === '채점확정') {
          nextExamStatus = '채점확정';
        }

        let { error: uErr } = await supabase.from('exam_assignment').update({ total_score: finalScore, status: nextExamStatus }).eq('assignment_id', parseInt(assignmentId as string));
        if (uErr) throw new Error("시험지 총점 업데이트 실패: " + uErr.message);
        setAssignmentStatus(nextExamStatus);

        // 🛡️ [대외비 보호] 입학테스트·진단평가는 대외비 문항이므로 오답노트(student_incorrect_record)에 절대 적재하지 않음!
        const isConfidentialDiag = isAdmissionExamType(headerInfo.type) || isConfidentialExamText(headerInfo.type) || isConfidentialExamText(headerInfo.title);
        if (!isConfidentialDiag) {
          const { data: exInc } = await supabase.from('student_incorrect_record').select('record_id, question_id').eq('student_id', contextIds.studentId);
          const incInserts: any[] = [];
          const incUpdates: any[] = [];
          const insertedQids = new Set<string>();
          const nowIso = new Date().toISOString();

          updateKeys.forEach(ansId => {
            const data = pendingUpdates[ansId];
            const code = data.grading_code;
            const hadWrong = parseWrongLog(wrongLogByAnswerId[ansId]).length > 0;
            const isFirstTryCorrect = ['O', 'TO', 'RO', 'a', 'b', 'c'].includes(code) && !hadWrong;
            const isResolvedNow = isCompletedGradeCode(code, gradingCodeMeta);
            
            if (data.question_id) {
              const qKey = String(data.question_id);
              const match = exInc?.find(e => String(e.question_id) === qKey);
              const p = { student_id: contextIds.studentId, question_id: data.question_id, source_type: headerInfo.type || '시험지', status: code, resolved_at: isResolvedNow ? nowIso : null };
              if (match) incUpdates.push({ record_id: match.record_id, ...p });
              else if (!isFirstTryCorrect && !insertedQids.has(qKey)) {
                insertedQids.add(qKey);
                incInserts.push(p);
              }
            }
          });

          if (incInserts.length > 0) {
            let { error: incErr } = await supabase.from('student_incorrect_record').insert(incInserts);
            if (incErr) throw new Error("시험 오답노트 새로 등록 실패: " + incErr.message);
          }
          if (incUpdates.length > 0) {
            const upPromises = incUpdates.map(u => 
              supabase.from('student_incorrect_record').update({ status: u.status, resolved_at: u.resolved_at }).eq('record_id', u.record_id)
            );
            const results = await Promise.all(upPromises);
            const errs = results.filter(r => r.error);
            if (errs.length > 0) throw new Error("기존 시험 오답노트 수정 실패: " + errs[0].error?.message);
          }

          triggerRealtimeQuestionCalibration({
            questionIds: updateKeys.map(k => pendingUpdates[k]?.question_id),
            studentIds: [contextIds.studentId],
          });
        }

        await loadExamResults();
        alert(
          isConfidentialDiag
            ? `🎉 [진단평가] 채점 내역 저장이 완료되었습니다! (총점: ${finalScore}점 · 대외비 문항이므로 오답노트에는 연동되지 않습니다)`
            : `🎉 [${headerInfo.type || '시험'}] 채점 내역 저장 및 오답노트 연동이 완료되었습니다! (총점: ${finalScore}점)`
        );
        
        if (isAdmissionExamType(headerInfo.type)) {
          const { data: repCheck } = await supabase.from('admission_test_report').select('report_id').eq('assignment_id', parseInt(assignmentId as string)).maybeSingle();
          setShowReportBtn(!!repCheck);
        }
      }
      setPendingUpdates({});
    } catch (err: any) { 
      console.error("저장 중 상세 오류 내역:", err);
      alert(`❌ 오류 발생:\n${err.message || '데이터베이스 저장 중 문제가 발생했습니다.'}`); 
    } finally { 
      setIsSaving(false); 
    }
  };

  const triggerReportGeneration = async () => {
    if (!canCreateReport) return alert("⛔ 진단 리포트를 생성할 권한이 없습니다.");
    if (Object.keys(pendingUpdates).length > 0) return alert("⚠️ 저장되지 않은 채점이 있습니다. 채점 내역을 먼저 저장하세요.");
    setIsGeneratingReport(true);
    try {
      const { data: upAns } = await supabase.from('student_answer').select('question_id, earned_score, grading_code, is_correct').eq('exam_assignment_id', parseInt(assignmentId as string));
      const dedupScoreMap = new Map();
      upAns?.forEach((a:any) => {
        const key = String(a.question_id);
        const existing = dedupScoreMap.get(key);
        if (!existing || Number(a.earned_score || 0) > Number(existing.earned_score || 0)) {
          dedupScoreMap.set(key, a);
        }
      });
      let tempT = 0; dedupScoreMap.forEach((a:any) => tempT += (Number(a.earned_score) || 0));
      const finalScore = roundScore(tempT);

      const { meta: metaData, mData, rBase } = await loadAdmissionStandardData(supabase, contextIds.standardName);
      if (!metaData || metaData.length === 0) throw new Error(`[${contextIds.standardName}] 기준표가 없습니다.`);

      let sGeo=0, sMea=0, sStat=0, sRule=0, sCalc=0;
      let sCalcSense=0, sSpatial=0, sLogic=0;
      let sThink=0, sPersist=0, sKnow=0;
      let maxThink=0, maxPersist=0, maxKnow=0;
      let sD1=0, sD2=0, sD3=0, sD4=0, sD5=0;
      let recalcTotal = 0;

      resultData.forEach((g, idx) => {
        const qNumStr = String(g.items[0]?.question?.question_number || '');
        const match = qNumStr.match(/\d+/);
        const lNum = match ? parseInt(match[0], 10) : (idx + 1);
        const meta = mData[idx + 1] || { difficulty_level: 3, math_category: '수와 연산', assigned_score: 100 / (resultData.length || 30) } as any;
        const groupMax = Number(meta.assigned_score) || (100 / (resultData.length || 30));
        const subScore = groupMax / (g.items.length || 1);

        g.items.forEach((row: any) => {
          const dbAns = upAns?.find((a:any) => String(a.question_id) === String(row.question_id)) || row.answer;
          const { earned } = computeItemEarnedByStandard(dbAns, subScore, row.assigned_score, gradingCodeMeta, true);
          const assigned = subScore;
          recalcTotal += earned;
          const diff = Number(meta.difficulty_level) || 3;
          
          if (diff===1) sD1+=earned; else if(diff===2) sD2+=earned; else if(diff===3) sD3+=earned; else if(diff===4) sD4+=earned; else if(diff===5) sD5+=earned;
          const cat = meta.math_category;
          if (cat==='도형') sGeo+=earned; else if(cat==='측정') sMea+=earned; else if(cat==='확률과 통계') sStat+=earned; else if(cat==='규칙과 논리' || cat==='규칙성') sRule+=earned; else if(cat==='수와 연산') sCalc+=earned;
          
          if(meta.is_calc_sense) sCalcSense+=earned; if(meta.is_spatial_perception) sSpatial+=earned; if(meta.is_logical_reasoning) sLogic+=earned;
          if(meta.is_thinking_ability) { sThink+=earned; maxThink+=assigned; }
          if(meta.is_task_persistence) { sPersist+=earned; maxPersist+=assigned; }
          if(meta.is_background_knowledge) { sKnow+=earned; maxKnow+=assigned; }
        });
      });

      const finalMaxThink = rBase.max_thinking > 0 ? rBase.max_thinking : maxThink;
      const finalMaxPersist = rBase.max_persistence > 0 ? rBase.max_persistence : maxPersist;
      const finalMaxKnow = rBase.max_knowledge > 0 ? rBase.max_knowledge : maxKnow;

      const getLv = (e: number, m: number) => { if (m===0) return '중'; const p = (e/m)*100; if(p>=70) return '상'; if(p>=40) return '중'; return '하'; };
      const lvThink = getLv(sThink, finalMaxThink); const lvPersist = getLv(sPersist, finalMaxPersist); const lvKnow = getLv(sKnow, finalMaxKnow);

      const { data: cmtData } = await supabase.from('admission_eval_comment').select('comment_text').eq('thinking_level', lvThink).eq('persistence_level', lvPersist).eq('knowledge_level', lvKnow).maybeSingle();

      const payload: any = {
        assignment_id: parseInt(assignmentId as string), 
        student_id: contextIds.studentId, 
        exam_id: contextIds.examPaperId,
        total_score: recalcTotal > 0 ? roundScore(recalcTotal) : finalScore,
        score_geometry: sGeo, score_measure: sMea, score_stat: sStat, score_rule: sRule, score_calc: sCalc,
        score_calc_sense: sCalcSense, score_spatial_percep: sSpatial, score_logical_reason: sLogic,
        score_thinking: sThink, score_persistence: sPersist, score_knowledge: sKnow,
        score_diff_1: sD1, score_diff_2: sD2, score_diff_3: sD3, score_diff_4: sD4, score_diff_5: sD5,
        level_thinking: lvThink, level_persistence: lvPersist, level_knowledge: lvKnow,
        final_comment: cmtData ? cmtData.comment_text : '분석 코멘트 없음'
      };

      const assignIdNum = parseInt(assignmentId as string);
      const { data: existingReport } = await supabase.from('admission_test_report').select('report_id').eq('assignment_id', assignIdNum).maybeSingle();

      if (existingReport) {
        const { error: repErr } = await supabase.from('admission_test_report').update(payload).eq('report_id', existingReport.report_id);
        if (repErr) throw new Error(repErr.message);
      } else {
        const { error: repErr } = await supabase.from('admission_test_report').insert([payload]);
        if (repErr) throw new Error(repErr.message);
      }

      alert("✅ 진단 리포트 재생성 완료! 이제 새 데이터가 반영됩니다.");
      
      setShowReportBtn(true);
      
    } catch(e: any) { 
      console.error("리포트 생성 상세 오류 내역:", e);
      alert("❌ 리포트 생성 오류:\n" + e.message); 
    } finally { 
      setIsGeneratingReport(false); 
    }
  };

  const handleDeleteReport = async () => {
    if (!canCreateReport) return alert("⛔ 진단 리포트를 삭제할 권한이 없습니다.");
    if (!confirm("⚠️ 정말 이 진단 리포트를 삭제하시겠습니까?\n(채점 내역은 그대로 유지되며, 분석 리포트 데이터만 완전히 삭제됩니다.)")) return;
    
    setIsDeletingReport(true);
    try {
      const { error } = await supabase.from('admission_test_report')
        .delete()
        .eq('assignment_id', parseInt(assignmentId as string));
        
      if (error) throw new Error(error.message);
      
      setShowReportBtn(false); 
      alert("🗑️ 진단 리포트가 완전히 파기되었습니다. 새롭게 채점 후 다시 생성해주세요.");
    } catch (e: any) {
      console.error("리포트 삭제 상세 오류 내역:", e);
      alert("❌ 리포트 삭제 오류:\n" + e.message);
    } finally {
      setIsDeletingReport(false);
    }
  };

  const getSubCodeTitle = (cd: string) => {
    switch (cd) {
      case 'a': return 'a (단순 계산 실수)';
      case 'b': return 'b (문제를 잘못 읽음)';
      case 'c': return 'c (개념 적용 오류)';
      case 'x': return 'x (과정이 없는 오답)';
      case 'y': return 'y (풀이 과정 누락)';
      case 'z': return 'z (산발적 풀이 또는 악필)';
      case 'p': return 'p (과정이 보이는 오답)';
      case 'q': return 'q (과정 절반 맞음)';
      default: return '세부 채점 옵션';
    }
  };

  const handleGoBack = () => {
    try {
      const fromParam = searchParams.get("from");
      const targetStuId = searchParams.get("student_id") || contextIds.studentId;
      if (fromParam === "student_exam" && targetStuId) {
        const returnSub = searchParams.get("return_sub") || (isAdmissionExamType(headerInfo.type) ? "weekly" : "quarterly");
        router.push(
          `/student/${encodeURIComponent(String(targetStuId))}?tab=exam&sub=${encodeURIComponent(returnSub)}`
        );
        return;
      }

      const fromStorage = sessionStorage.getItem("logica_exam_list_from_grading_modal") === "1";
      const savedModalRaw = sessionStorage.getItem("logica_exam_list_grading_modal");
      let savedModal: any = null;
      if (savedModalRaw) {
        try { savedModal = JSON.parse(savedModalRaw); } catch (e) {}
      }

      if (!isHomeworkMode && (fromParam === "exam_list" || fromStorage || (savedModal && savedModal.isOpen))) {
        const targetExamId = searchParams.get("exam_id") || contextIds.examPaperId || savedModal?.examId || "";
        const targetTitle = searchParams.get("exam_title") || savedModal?.title || headerInfo.title.replace(/^📝\s*/, "").replace(/\s*채점표$/, "") || "";
        if (targetExamId) {
          sessionStorage.setItem(
            "logica_exam_list_grading_modal",
            JSON.stringify({ isOpen: true, examId: String(targetExamId), title: String(targetTitle) })
          );
          router.push(
            `/exam-list?open_grading_exam_id=${encodeURIComponent(String(targetExamId))}&open_grading_title=${encodeURIComponent(String(targetTitle))}`
          );
          return;
        }
      }
    } catch (e) {}
    router.back();
  };

  const isAdmView = isAdmissionExamType(headerInfo.type);
  const isPeriodicView = isPeriodicEvalExamType(headerInfo.type);
  const isExamGradedDone = ['채점완료', '제출완료', '완료', '최종완료'].includes(assignmentStatus);

  return (
    <div className="flex h-screen overflow-hidden bg-[#f1f5f9] w-full">
      <main className="flex-1 overflow-y-auto custom-scroll p-4 sm:p-8 relative">
        <div className="max-w-[1500px] w-full mx-auto relative pb-24">
          
          <div className="bg-brand text-white p-6 rounded-t-2xl shadow-md flex justify-between items-center no-print">
            <div>
              <button onClick={handleGoBack} className="text-white hover:text-blue-200 flex items-center gap-2 font-bold text-lg mb-2 transition-colors bg-blue-900/40 px-4 py-2 rounded-xl border border-blue-800/50 w-fit shadow-sm">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 19l-7-7m0 0l7-7m-7 7h18"></path></svg> 뒤로가기
              </button>
              <h1 className="text-2xl font-bold tracking-tight">{headerInfo.title}</h1>
              <p className="text-blue-200 text-sm mt-1">{headerInfo.subtitle}</p>
            </div>
            <div className="text-right flex items-center gap-4">
              {isAdmView && canViewReport && showReportBtn && (
                <button onClick={() => {
                  const bustStr = new Date().getTime().toString(36) + Math.random().toString(36).substring(2);
                  window.open(`/print/report?assignment_id=${assignmentId}&_bust=${bustStr}`, '_blank');
                }} className="bg-emerald-500 hover:bg-emerald-600 text-white font-bold px-5 py-2.5 rounded-xl shadow-lg flex items-center gap-2 transition-colors">
                  📊 진단 분석 레포트 열기
                </button>
              )}
              {!isAdmView && isPeriodicView && isExamGradedDone && assignmentId && (
                <button onClick={() => {
                  window.open(`/print/eval-report?assignment_id=${assignmentId}`, '_blank');
                }} className="bg-emerald-500 hover:bg-emerald-600 text-white font-bold px-5 py-2.5 rounded-xl shadow-lg flex items-center gap-2 transition-colors">
                  📊 평가 분석 리포트 열기
                </button>
              )}
              <span className="text-lg font-bold bg-blue-900/50 px-4 py-2 rounded-lg border border-blue-800 flex items-center whitespace-nowrap shrink-0">
                현재 실시간 총점: <span className="text-emerald-300 text-3xl font-bold ml-3">{totalScore}</span> <span className="ml-1 text-sm text-blue-200 font-normal">점</span>
              </span>
            </div>
          </div>

          <div className="bg-white shadow-md rounded-b-2xl overflow-hidden overflow-x-auto custom-scroll no-print">
            <table className="w-full text-left border-collapse min-w-max">
              <thead className="bg-slate-100 text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="p-3 w-12 text-center font-bold text-sm">번호</th>
                  <th className="p-3 w-20 text-center font-bold text-sm">문제보기</th>
                  <th className="p-3 w-[150px] font-bold text-sm">정답 (DB)</th>
                  <th className="p-3 w-[200px] font-bold text-sm">학생 답안</th>
                  <th className="p-3 w-16 text-center font-bold text-sm">배점</th>
                  <th className="p-3 w-16 text-center font-bold text-sm">상태</th>
                  <th className="p-3 font-bold text-left pl-4 min-w-[360px]">
                    <div className="flex items-center justify-between">
                      <span className="text-sm">컴팩트 채점 도구 (16버튼)</span>
                      <div className="flex gap-2">
                        <button onClick={() => markAll('O')} className="px-2.5 py-1 bg-emerald-100 text-emerald-700 hover:bg-emerald-200 rounded text-xs font-bold border border-emerald-300 transition-colors">✅ 전체 O</button>
                        <button onClick={() => markAll('X')} className="px-2.5 py-1 bg-rose-100 text-rose-700 hover:bg-rose-200 rounded text-xs font-bold border border-rose-300 transition-colors">❌ 전체 X</button>
                      </div>
                    </div>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {resultData.length === 0 ? <tr><td colSpan={7} className="p-12 text-center text-slate-500 font-bold text-lg">데이터 동기화 중입니다...</td></tr> : 
                  resultData.map((g, gIdx) => {
                    const gNum = gIdx + 1;
                    return g.items.map((row: any, subIdx: number) => {
                      const q = row.question; const a = row.answer;
                      const currentCode = pendingUpdates[a.answer_id]?.grading_code || a.grading_code || "";
                      
                      let markHtml = <span className="text-slate-300 font-bold">-</span>;
                      if (currentCode) {
                        if (['O', 'TO', 'RO'].includes(currentCode)) markHtml = <span className="text-emerald-500 font-bold text-xl">{currentCode}</span>;
                        else if (currentCode === 'TC') markHtml = <span className="text-violet-600 font-bold text-xl" title="선생님과 고침 (완료)">TC</span>;
                        else if (['X', 'TX'].includes(currentCode)) markHtml = <span className="text-red-500 font-bold text-xl">{currentCode}</span>;
                        else if (currentCode === '☆') markHtml = <span className="text-amber-500 font-bold text-xl">☆</span>;
                        else if (currentCode === 'B') markHtml = <span className="text-slate-500 font-bold text-lg block border border-slate-300 rounded bg-white w-6 h-6 mx-auto"></span>;
                        else if (['a','b','c','x','y','z','p','q'].includes(currentCode)) markHtml = <span className="text-sky-500 font-bold text-lg">{currentCode}</span>;
                      }

                      const rowBg = ['O', 'TO', 'RO', 'a', 'b', 'c'].includes(currentCode)
                        ? 'bg-emerald-50/30'
                        : currentCode === 'TC'
                          ? 'bg-violet-50/40'
                          : ['X', 'TX', 'x', 'y', 'z', 'p', 'q', '☆', 'B'].includes(currentCode)
                            ? 'bg-red-50/30'
                            : 'bg-white';
                      const qPrefix = g.items.length > 1 ? `<span class="text-blue-600 font-bold mr-1">(${subIdx + 1})</span> ` : '';
                      const qAnswer = formatMathTextForWeb(q.answer || "정보 없음");

                      let sAnswerHTML = <div className="whitespace-pre-wrap" dangerouslySetInnerHTML={{ __html: formatMathTextForWeb(a.student_input || "미입력") }} />;
                      if (a.student_input?.startsWith("data:image")) {
                        sAnswerHTML = <img src={a.student_input} className="w-10 h-10 object-contain bg-white border border-slate-300 rounded-md cursor-zoom-in hover:scale-[4.2] hover:z-30 hover:shadow-2xl transition-transform origin-center relative z-10" alt="student_answer" />;
                      }

                      const wrongLog = wrongLogByAnswerId[a.answer_id] || [];

                      return (
                        <tr key={a.answer_id} className={`transition-colors border-b border-slate-200 ${rowBg}`}>
                          {subIdx === 0 && <td className="p-3 text-center font-bold text-sm text-brand border-b border-slate-200 bg-white" rowSpan={g.items.length}>{gNum}</td>}
                          {subIdx === 0 && (
                            <td className="p-3 text-center border-b border-slate-200 bg-white" rowSpan={g.items.length}>
                              <button onClick={() => setModalQ(g)} className="bg-white border border-slate-300 hover:bg-slate-100 hover:border-slate-400 text-slate-600 text-xs font-bold py-1.5 px-2 rounded shadow-sm w-full">문제 🔍</button>
                            </td>
                          )}
                          <td className="p-3 font-bold text-emerald-700 bg-white/50 text-[13px] leading-tight break-all whitespace-pre-wrap">
                            <span dangerouslySetInnerHTML={{ __html: qPrefix + qAnswer }} />
                          </td>
                          <td className="p-3 font-bold text-blue-700 bg-white/50 text-[13px] leading-tight break-all whitespace-pre-wrap">
                            <div className="flex items-center justify-between gap-2">
                              <div className="min-w-0 relative whitespace-pre-wrap">{sAnswerHTML}</div>
                              {wrongLog.length > 0 && (
                                <button onClick={() => setModalWrongLog(wrongLog)} title={`이전 오답 ${wrongLog.length}개 보기`} className="shrink-0 relative w-5 h-5 rounded-full bg-rose-50 hover:bg-rose-500 text-rose-500 hover:text-white flex items-center justify-center text-xs leading-none transition-colors border border-rose-200 z-0">
                                  📝
                                  <span className="absolute -top-1 -right-1 bg-rose-500 text-white text-[8px] font-bold rounded-full w-3.5 h-3.5 flex items-center justify-center leading-none">{wrongLog.length}</span>
                                </button>
                              )}
                            </div>
                          </td>
                          <td className="p-3 text-center font-bold text-slate-500 bg-slate-50/50 text-xs">{roundScore(row.assigned_score)}점</td>
                          <td className="p-3 text-center">{markHtml}</td>
                          <td className="p-3 text-left pl-4">
                            <div className="flex flex-col gap-1.5 min-w-[280px] max-w-[360px]">
                              <div className="grid grid-cols-8 gap-1">
                                <GradeButton code="O" title="정답 (완료)" currentCode={currentCode} ansId={a.answer_id} qId={row.question_id} tqId={row.tq_id} onClick={handleGradeClick} />
                                <GradeButton code="X" title="오답 (미완료)" currentCode={currentCode} ansId={a.answer_id} qId={row.question_id} tqId={row.tq_id} onClick={handleGradeClick} />
                                <GradeButton code="RO" title="도움 없이 재도전 정답 (완료)" currentCode={currentCode} ansId={a.answer_id} qId={row.question_id} tqId={row.tq_id} onClick={handleGradeClick} />
                                <GradeButton code="TO" title="힌트 후 정답 (완료)" currentCode={currentCode} ansId={a.answer_id} qId={row.question_id} tqId={row.tq_id} onClick={handleGradeClick} />
                                <GradeButton code="TC" title="선생님과 고침 (완료 · 0점)" currentCode={currentCode} ansId={a.answer_id} qId={row.question_id} tqId={row.tq_id} onClick={handleGradeClick} />
                                <GradeButton code="TX" title="힌트 후 오답 (미완료)" currentCode={currentCode} ansId={a.answer_id} qId={row.question_id} tqId={row.tq_id} onClick={handleGradeClick} />
                                <GradeButton code="☆" title="별표 질문 (미완료)" currentCode={currentCode} ansId={a.answer_id} qId={row.question_id} tqId={row.tq_id} onClick={handleGradeClick} />
                                <GradeButton code="B" title="빈칸 미응시 (미완료)" currentCode={currentCode} ansId={a.answer_id} qId={row.question_id} tqId={row.tq_id} onClick={handleGradeClick} />
                              </div>
                              <div className="grid grid-cols-8 gap-1 border-t border-slate-200 pt-1.5 mt-0.5">
                                {['a','b','c','x','y','z','p','q'].map(cd => (
                                  <GradeButton key={cd} code={cd} title={getSubCodeTitle(cd)} currentCode={currentCode} ansId={a.answer_id} qId={row.question_id} tqId={row.tq_id} onClick={handleGradeClick} />
                                ))}
                              </div>
                            </div>
                          </td>
                        </tr>
                      );
                    });
                  })
                }
              </tbody>
            </table>

            <div className="mt-8 mb-6 flex justify-center no-print">
              <button 
                onClick={handleGoBack} 
                className="bg-brand hover:bg-blue-900 text-white font-bold text-[15px] py-4 px-12 rounded-xl shadow-lg transition-transform hover:-translate-y-1 flex items-center gap-2"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 19l-7-7m0 0l7-7m-7 7h18"></path></svg>
                {isAdmView ? "이전 화면으로 (진단평가 관리)" : "이전 화면으로 돌아가기"}
              </button>
            </div>

            <div className="bg-slate-50 border-t border-slate-200 p-6 flex justify-end items-center sticky bottom-0 z-10 gap-3 shadow-[0_-10px_20px_rgba(0,0,0,0.03)]">
              <span className={`mr-5 text-sm font-bold ${Object.keys(pendingUpdates).length > 0 ? 'text-orange-500' : 'text-slate-500'}`}>
                저장 대기 중인 변경사항: {Object.keys(pendingUpdates).length}건 {Object.keys(pendingUpdates).length > 0 && '🟡'}
              </span>
              <button onClick={saveOnlyGrades} disabled={isSaving} className="bg-slate-700 hover:bg-slate-800 text-white font-bold text-lg py-3.5 px-6 rounded-xl shadow-lg transition-transform hover:-translate-y-0.5 disabled:opacity-50">
                {isSaving ? "저장 중... ⏳" : isAdmView ? "1️⃣ 채점 내역 DB 저장" : "1️⃣ 채점 내역 DB 저장 및 오답노트 전송"}
              </button>
              {canCreateReport && isAdmView && (
                <button onClick={triggerReportGeneration} disabled={isGeneratingReport} className="bg-[#e74c3c] hover:bg-red-700 text-white font-bold text-lg py-3.5 px-6 rounded-xl shadow-lg transition-transform hover:-translate-y-0.5 disabled:opacity-50">
                  {isGeneratingReport ? "리포트 생성 중... ⏳" : "2️⃣ 진단 리포트 생성하기 🪄"}
                </button>
              )}
              {canViewReport && isAdmView && showReportBtn && (
                <button onClick={() => {
                  const bustStr = new Date().getTime().toString(36) + Math.random().toString(36).substring(2);
                  window.open(`/print/report?assignment_id=${assignmentId}&_bust=${bustStr}`, '_blank');
                }} className="bg-emerald-500 hover:bg-emerald-600 text-white font-bold text-lg py-3.5 px-6 rounded-xl shadow-lg transition-transform hover:-translate-y-0.5">
                  3️⃣ 진단 리포트 열기 📊
                </button>
              )}
              {canCreateReport && isAdmView && showReportBtn && (
                <button 
                  onClick={handleDeleteReport} 
                  disabled={isDeletingReport} 
                  className="bg-white hover:bg-rose-50 text-rose-500 font-bold text-sm py-3.5 px-4 rounded-xl shadow-sm transition-transform hover:-translate-y-0.5 border border-rose-200 ml-4 disabled:opacity-50"
                >
                  {isDeletingReport ? "삭제 중..." : "🗑️ 리포트 삭제"}
                </button>
              )}
            </div>
          </div>
        </div>

        {modalQ && (
          <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-4 no-print">
            <div className="bg-white w-full max-w-3xl max-h-[90vh] rounded-2xl shadow-2xl flex flex-col overflow-hidden">
              <div className="bg-brand p-4 text-white flex justify-between items-center shrink-0">
                <h2 className="font-bold text-lg flex items-center gap-2"><span>🔍</span> 문항 상세 및 해설 뷰어</h2>
                <button onClick={() => setModalQ(null)} className="text-white hover:text-rose-400 font-bold text-2xl leading-none">&times;</button>
              </div>
              <div className="p-6 overflow-y-auto custom-scroll flex-1 bg-slate-50 space-y-6">
                <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm">
                  <h3 className="font-bold text-slate-800 border-b border-slate-100 pb-2 mb-3">질문 (Question)</h3>
                  {modalQ.items.map((row: any, idx: number) => {
                    const q = row.question; const pre = modalQ.items.length > 1 ? `<b class="text-blue-600">(${idx + 1})</b> ` : '';
                    return (
                      <div key={idx} className="mb-4">
                        <div dangerouslySetInnerHTML={{ __html: pre + formatMathTextForWeb(q.question) }} className="math-text text-slate-700 font-medium whitespace-pre-wrap" />
                        {getCleanUrl(q.image_url) && <img src={getCleanUrl(q.image_url)} className="max-w-full mt-2 rounded-lg border border-slate-200" alt="Q" />}
                        {getCleanUrl(q.image_2_url) && <img src={getCleanUrl(q.image_2_url)} className="max-w-full mt-2 rounded-lg border border-slate-200" alt="Q2" />}
                        {q.question_2 && <div dangerouslySetInnerHTML={{ __html: formatMathTextForWeb(q.question_2) }} className="math-text text-slate-700 font-medium whitespace-pre-wrap mt-2" />}
                      </div>
                    );
                  })}
                </div>
                <div className="bg-blue-50 p-5 rounded-xl border border-blue-100 shadow-sm">
                  <h3 className="font-bold text-blue-800 border-b border-blue-200 pb-2 mb-3">정답 (Answer)</h3>
                  {modalQ.items.map((row: any, idx: number) => {
                    const q = row.question; const pre = modalQ.items.length > 1 ? `<b class="text-blue-600">(${idx + 1})</b> ` : '';
                    const qidForReport = q?.real_question_id || q?.question_id || row?.question_id;
                    return (
                      <div key={idx} className="mb-4 flex flex-col gap-2">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div dangerouslySetInnerHTML={{ __html: pre + formatMathTextForWeb(q.answer) }} className="math-text text-blue-700 font-bold text-lg whitespace-pre-wrap" />
                          <QuestionIssueReportButton
                            questionId={qidForReport}
                            currentAnswer={q?.answer}
                            studentId={contextIds.studentId || studentIdParam || null}
                          />
                        </div>
                        {getCleanUrl(q.answer_image_url) && <img src={getCleanUrl(q.answer_image_url)} className="max-w-xs mt-2 rounded border border-slate-200" alt="A" />}
                      </div>
                    );
                  })}
                </div>
                <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm">
                  <h3 className="font-bold text-slate-800 border-b border-slate-100 pb-2 mb-4">해설 및 풀이 단계</h3>
                  <div className="space-y-5 text-sm text-slate-600">
                    {modalQ.items.map((row: any, idx: number) => {
                      const q = row.question; const pre = modalQ.items.length > 1 ? `(${idx + 1}) ` : '';
                      return (
                        <div key={idx} className="space-y-4">
                          {q.step_1_concept && <div><strong className="text-indigo-600 block mb-1.5 flex items-center gap-1"><span className="bg-indigo-100 text-indigo-600 px-1.5 rounded text-xs">Step 1</span> 핵심 개념</strong><div className="math-text bg-slate-50 p-3 rounded-lg border border-slate-100 whitespace-pre-wrap" dangerouslySetInnerHTML={{ __html: pre + formatMathTextForWeb(q.step_1_concept) }} /></div>}
                          {q.step_2_approach && <div><strong className="text-emerald-600 block mb-1.5 flex items-center gap-1"><span className="bg-emerald-100 text-emerald-600 px-1.5 rounded text-xs">Step 2</span> 접근 방법</strong><div className="math-text bg-slate-50 p-3 rounded-lg border border-slate-100 whitespace-pre-wrap" dangerouslySetInnerHTML={{ __html: pre + formatMathTextForWeb(q.step_2_approach) }} /></div>}
                          {q.step_3_process && <div><strong className="text-amber-600 block mb-1.5 flex items-center gap-1"><span className="bg-amber-100 text-amber-600 px-1.5 rounded text-xs">Step 3</span> 풀이 과정</strong><div className="math-text bg-slate-50 p-3 rounded-lg border border-slate-100 whitespace-pre-wrap" dangerouslySetInnerHTML={{ __html: pre + formatMathTextForWeb(q.step_3_process) }} /></div>}
                          {q.step_4_conclusion && <div><strong className="text-rose-600 block mb-1.5 flex items-center gap-1"><span className="bg-rose-100 text-rose-600 px-1.5 rounded text-xs">Step 4</span> 결론 도출</strong><div className="math-text bg-slate-50 p-3 rounded-lg border border-slate-100 whitespace-pre-wrap" dangerouslySetInnerHTML={{ __html: pre + formatMathTextForWeb(q.step_4_conclusion) }} /></div>}
                          {q.explanation && <div><strong className="text-slate-600 block mb-1.5">[일반 해설]</strong><div className="math-text bg-slate-50 p-3 rounded-lg border border-slate-100 whitespace-pre-wrap" dangerouslySetInnerHTML={{ __html: pre + formatMathTextForWeb(q.explanation) }} /></div>}
                          {q.solution && <div><strong className="text-slate-600 block mb-1.5">[일반 풀이]</strong><div className="math-text bg-slate-50 p-3 rounded-lg border border-slate-100 whitespace-pre-wrap" dangerouslySetInnerHTML={{ __html: pre + formatMathTextForWeb(q.solution) }} /></div>}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
              <div className="p-4 bg-white border-t border-slate-200 flex justify-end shrink-0"><button onClick={() => setModalQ(null)} className="px-6 py-2 bg-slate-800 hover:bg-slate-900 text-white font-bold rounded-lg shadow-sm">닫기</button></div>
            </div>
          </div>
        )}

        {modalWrongLog && (
          <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-4 no-print">
            <div className="bg-white w-full max-w-lg max-h-[85vh] rounded-2xl shadow-2xl flex flex-col overflow-hidden">
              <div className="bg-rose-600 p-4 text-white flex justify-between items-center shrink-0">
                <h2 className="font-bold text-lg flex items-center gap-2"><span>📝</span> 이전 오답 기록</h2>
                <button onClick={() => setModalWrongLog(null)} className="text-white hover:text-rose-200 font-bold text-2xl leading-none">&times;</button>
              </div>
              <div className="p-6 overflow-y-auto custom-scroll flex-1 bg-slate-50 space-y-3">
                {modalWrongLog?.map((entry, i) => {
                  const when = entry.at ? new Date(entry.at).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
                  return (
                    <div key={i} className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
                      <p className="text-xs font-bold text-slate-400">시도 {i + 1}{when ? ' · ' + when : ''}</p>
                      {entry.input?.startsWith('data:image') ? (
                        <img src={entry.input} className="max-w-full rounded-lg border border-slate-200 shadow-sm mt-2" alt="wrong_answer" />
                      ) : (
                        <p dangerouslySetInnerHTML={{ __html: formatMathTextForWeb(entry.input || '') }} className="math-text text-slate-700 font-bold mt-1 whitespace-pre-wrap" />
                      )}
                    </div>
                  );
                })}
              </div>
              <div className="p-4 bg-white border-t border-slate-200 flex justify-end shrink-0"><button onClick={() => setModalWrongLog(null)} className="px-6 py-2 bg-slate-800 hover:bg-slate-900 text-white font-bold rounded-lg shadow-sm">닫기</button></div>
            </div>
          </div>
        )}

      </main>
    </div>
  );
}

export default function ReviewPage() {
  return (
    <Suspense fallback={<div className="flex h-screen items-center justify-center font-bold text-slate-400">로딩 중...</div>}>
      <ReviewContent />
    </Suspense>
  );
}