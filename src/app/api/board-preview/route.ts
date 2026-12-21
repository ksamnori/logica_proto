// src/app/api/board-preview/route.ts
// 전자칠판(16:9 가로 화면) 재배치 미리보기 및 인플레이스 교정 API 라우트 디스패처

import { NextRequest } from "next/server";
import { verifyQuestionBankStaff } from "@/lib/questionBankStaffGuard";
import { INGEST_UPLOAD_MENUS, jsonError } from "@/lib/manuscriptIngestServer";
import { upgradeLatexFracDeep } from "@/lib/questionDbRow";
import { handleBoardPreviewGet } from "@/lib/board-preview-api/getHandler";
import {
  handleUploadImage,
  handleUpdateProblem,
} from "@/lib/board-preview-api/patchUpdateProblem";
import {
  handleSetProblemExcluded,
  handleSplitIntoSubproblems,
} from "@/lib/board-preview-api/patchSubproblemAndCut";
import {
  handleUpdateNonProblem,
  handleSavePageSlidePlan,
  handleSaveImageScale,
  handleSaveItemGaps,
  handleExtractImageToConceptNote,
} from "@/lib/board-preview-api/patchNonProblemAndLayout";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  return handleBoardPreviewGet(req);
}

export async function PATCH(req: NextRequest) {
  const auth = await verifyQuestionBankStaff(req, [
    ...INGEST_UPLOAD_MENUS,
    "/taxonomy-editor",
    "/board-preview",
    "action_edit_question",
  ]);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { staff } = auth;
  const { db } = staff;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonError(400, "JSON 본문이 필요합니다.");
  }

  const action = String(body?.action || "").trim();
  if (action && action !== "upload_image" && body && typeof body === "object") {
    for (const mathKey of [
      "question",
      "question_2",
      "shared_stem",
      "common_stem",
      "answer",
      "explanation",
      "solution",
      "step_1_concept",
      "step_2_approach",
      "step_3_process",
      "step_4_conclusion",
      "content",
      "options",
      "sub_questions",
      "sub_items",
    ]) {
      if (mathKey in body && body[mathKey] !== null && body[mathKey] !== undefined) {
        body[mathKey] = upgradeLatexFracDeep(body[mathKey]);
      }
    }
  }

  const ctx = { req, staff, db, body };

  switch (action) {
    case "upload_image":
      return handleUploadImage(ctx);
    case "update_problem":
      return handleUpdateProblem(ctx);
    case "update_non_problem":
      return handleUpdateNonProblem(ctx);
    case "set_problem_excluded":
      return handleSetProblemExcluded(ctx);
    case "split_into_subproblems":
      return handleSplitIntoSubproblems(ctx);
    case "save_page_slide_plan":
      return handleSavePageSlidePlan(ctx);
    case "save_image_scale":
      return handleSaveImageScale(ctx);
    case "save_item_gaps":
      return handleSaveItemGaps(ctx);
    case "extract_image_to_concept_note":
      return handleExtractImageToConceptNote(ctx);
    default:
      return jsonError(400, `지원하지 않는 action 입니다: ${action}`);
  }
}
