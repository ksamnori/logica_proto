// src/lib/clinic-pad-preview/padPreviewData.ts
// 테스트용 클리닉패드 데이터 조회. 학생 포털(/student/portal)·패드(/clinic/viewer)와 같은 기준으로
// 과제를 고르되, 이 파일에서는 DB를 읽기만 합니다. (상태 자동 갱신·오답 프린트 생성·포인트 행 생성 없음)
import { supabase } from "@/lib/supabase";
import { resolvePendingHomeworkQuestions } from "@/lib/clinicHomework";
import {
  isConfidentialExamText,
  isConfidentialIncorrectRecord,
} from "@/lib/confidentialExamGuard";
import {
  dedupeExamItems,
  fetchQuestionsWithFallback,
  normalizeExamQuestionId,
  resolveQuestionOrPlaceholder,
} from "@/lib/examItemIntegrity";
import { shouldPreferAnswerCandidate } from "@/lib/gradingCodes";
import { getCleanUrl, resolveHintFields, safeParseOptions } from "@/app/clinic/viewer/utils";
import {
  buildExamQuestionScoreMap,
  extractHiddenImageSet,
  isQuestionImageHidden,
  isWeeklyIncorrectExam,
  type PadBoxKey,
  type PadTask,
  type PadTaskProgress,
} from "@/components/clinic/ClinicPreviewSimulator";
import {
  type ExamImageScale,
  getExamImageStyle,
  isDefaultImageScale,
  parseImageScale,
  preloadNaturalWidths,
  readBoxWidthPct,
} from "@/lib/exam/examImageSize";
import { preloadGlyphRatios } from "@/lib/exam/imageTextSize";
import { parseExamLayoutSettings } from "@/lib/examLineage";
import { padQuestionImageHtml, renderPadBoardHtml } from "./padBoardHtml";

const SOLVED_CODES = ["O", "TO", "RO", "TC", "a", "b", "c"];
const FINAL_STATUSES = ["최종완료", "완료", "채점완료"];
const ENDED_ENROLLMENT_STATUSES = ["수강종료", "종료", "퇴원", "취소"];
const IN_CHUNK = 150;

export interface PadStudent {
  id: string;
  name: string;
  classes: string[];
}

export interface PadPortalItem {
  key: string;
  id: string | number;
  title: string;
  remain: number;
  status: string;
  score: number | null;
  type: "exam" | "hw";
  exType?: string;
}

export interface PadClassTasks {
  regularExams: PadPortalItem[];
  similarExams: PadPortalItem[];
  hwList: PadPortalItem[];
  overdueList: PadPortalItem[];
  hasAnyExamCleared: boolean;
}

export interface PadPortalData {
  byClass: Record<string, PadClassTasks>;
  /** 통합 오답 클리닉에 들어갈 문항 id */
  incorrectQids: string[];
}

const one = <T,>(v: T | T[] | null | undefined): T | null =>
  Array.isArray(v) ? v[0] ?? null : v ?? null;

const unwrap = <T,>(res: { data: T | null; error: { message: string } | null }, label: string): T => {
  if (res.error) throw new Error(`${label} 조회 실패: ${res.error.message}`);
  return (res.data ?? []) as T;
};

async function selectIn(table: string, cols: string, col: string, ids: any[], label: string) {
  const rows: any[] = [];
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const res = await supabase.from(table).select(cols).in(col, ids.slice(i, i + IN_CHUNK));
    rows.push(...(unwrap(res as any, label) as any[]));
  }
  return rows;
}

const toPadStudent = (row: any): PadStudent => {
  const names = (row.enrollment || [])
    .filter(
      (e: any) => !ENDED_ENROLLMENT_STATUSES.includes(String(e?.status || "").trim()) && !e?.end_date
    )
    .map((e: any) => one<any>(e.class)?.name)
    .filter(Boolean) as string[];
  const classes = Array.from(new Set(names));
  return { id: row.student_id, name: row.name || "", classes: classes.length ? classes : ["반 미배정"] };
};

/** 이름으로 학생을 찾습니다. 기본값 '테스트'는 테스트 학생 목록을 뜻합니다. */
export async function searchPadStudents(keyword: string): Promise<PadStudent[]> {
  const kw = keyword.trim().replace(/[%_\\]/g, "") || "테스트";
  let query = supabase
    .from("student")
    .select("student_id, name, enrollment(status, end_date, class(name))")
    .ilike("name", `%${kw}%`)
    .order("name", { ascending: true })
    .limit(30);
  const tenantId = localStorage.getItem("logica_tenant_id");
  if (tenantId) query = query.eq("tenant_id", tenantId);
  return (unwrap(await query, "학생") as any[]).map(toPadStudent);
}

/** 학생 포털과 같은 제목 정리 규칙 */
function cleanTitle(raw: string | null | undefined, studentName: string): string {
  if (!raw) return "제목 없음";
  let t = studentName ? raw.split(`[${studentName}]`).join("").trim() : raw;
  const collapse = (label: string, re: RegExp, unit: RegExp) => {
    const m = t.match(re);
    if (!m) return;
    const count = m[0].match(unit)?.length || 1;
    t = t.replace(re, count > 1 ? `${label} (${count}차) ` : `${label} `);
  };
  collapse("미완료 프린트", /(미완료\s*프린트\s*)+/, /미완료\s*프린트/g);
  collapse("오답 프린트", /(오답\s*프린트\s*)+/, /오답\s*프린트/g);
  return t.replace(/\s+/g, " ").trim() || "제목 없음";
}

const parseIdArray = (v: any): any[] => {
  if (Array.isArray(v)) return v;
  if (typeof v !== "string") return [];
  try {
    const p = JSON.parse(v);
    return Array.isArray(p) ? p : [];
  } catch {
    return [];
  }
};

/** 오전 6시에 바뀌는 학원 기준 날짜 (학생 포털과 동일) */
const getAcademyToday = () =>
  new Date(Date.now() + 9 * 60 * 60 * 1000 - 6 * 60 * 60 * 1000).toISOString().split("T")[0];

const isAdmissionAssignment = (ex: any, master: any): boolean =>
  Boolean(ex.admission_session_id) ||
  ["입학테스트", "진단평가"].includes(String(master?.exam_type || "").trim()) ||
  isConfidentialExamText(master?.exam_type) ||
  isConfidentialExamText(master?.title);

export async function loadPadPortal(student: PadStudent): Promise<PadPortalData> {
  const sid = student.id;
  const [classRes, incRes, hwAnsRes, examAnsRes, examsRes, hwResultRes] = await Promise.all([
    supabase.from("class").select("class_id, name").in("name", student.classes),
    supabase
      .from("student_incorrect_record")
      .select("question_id, tq_id, status, source_type, question_db(source_book_name, book_name, pdf_source)")
      .eq("student_id", sid)
      .in("status", ["X", "TX", "TO", "B"])
      .is("resolved_at", null),
    supabase
      .from("student_homework_answer")
      .select("homework_id, tq_id, grading_code")
      .eq("student_id", sid)
      .in("grading_code", SOLVED_CODES),
    supabase
      .from("student_answer")
      .select("exam_assignment_id, question_id, grading_code")
      .eq("student_id", sid)
      .in("grading_code", SOLVED_CODES),
    supabase
      .from("exam_assignment")
      .select(
        "assignment_id, admission_session_id, status, total_score, class_id, created_at, exam_master!inner(exam_type, title, sub_title, total_questions)"
      )
      .eq("student_id", sid),
    supabase.from("student_homework_result").select("homework_id, status").eq("student_id", sid),
  ]);

  const classIdByName = new Map<string, any>(
    (unwrap(classRes, "반") as any[]).map((c) => [c.name, c.class_id])
  );
  const activeClassIds = new Set(classIdByName.values());
  const exams = unwrap(examsRes, "시험지 배정") as any[];
  const examAnswers = unwrap(examAnsRes, "시험 답안") as any[];

  const solvedByExam = new Map<any, Set<any>>();
  examAnswers.forEach((a) => {
    if (!solvedByExam.has(a.exam_assignment_id)) solvedByExam.set(a.exam_assignment_id, new Set());
    solvedByExam.get(a.exam_assignment_id)!.add(a.question_id);
  });
  const solvedByHw = new Map<any, Set<any>>();
  (unwrap(hwAnsRes, "과제 답안") as any[]).forEach((a) => {
    if (!solvedByHw.has(a.homework_id)) solvedByHw.set(a.homework_id, new Set());
    solvedByHw.get(a.homework_id)!.add(a.tq_id);
  });
  const hwStatus = new Map<any, string>(
    (unwrap(hwResultRes, "과제 결과") as any[]).map((r) => [r.homework_id, r.status])
  );

  const hwFilters = [`target_student_id.eq.${sid}`];
  if (activeClassIds.size > 0) hwFilters.push(`class_id.in.(${[...activeClassIds].join(",")})`);
  const homeworks = unwrap(
    await supabase
      .from("homework_assignment")
      .select("homework_id, class_id, target_student_id, due_date, homework_title, target_questions")
      .or(hwFilters.join(","))
      .neq("homework_title", "[시스템] 수업 진도 완료 기록"),
    "과제"
  ) as any[];

  // ---- 통합 오답: 이미 오답 프린트에서 맞힌 문항, 정정 중인 시험·진단평가 문항은 제외 ----
  const incorrect = (unwrap(incRes, "오답") as any[]).filter((r) => !isConfidentialIncorrectRecord(r));
  const numericTqIds = [
    ...new Set(incorrect.map((r) => r.tq_id).filter((id) => id && !isNaN(Number(id)))),
  ];
  const tqRows = await selectIn("textbook_question", "tq_id, question_id", "tq_id", numericTqIds, "교재 문항");
  const qidByTq = new Map(tqRows.map((t) => [String(t.tq_id), t.question_id]));

  const excluded = new Set<string>();
  const printExamIds = new Set(
    exams
      .filter((ex) => ["오답프린트", "오답"].includes(one<any>(ex.exam_master)?.exam_type))
      .map((ex) => ex.assignment_id)
  );
  examAnswers.forEach((a) => {
    if (printExamIds.has(a.exam_assignment_id) && ["O", "RO", "TO", "TC"].includes(a.grading_code)) {
      excluded.add(String(a.question_id));
    }
  });
  const blockedExamIds = exams
    .filter(
      (ex) => ["채점확정", "보류"].includes(ex.status) || isAdmissionAssignment(ex, one(ex.exam_master))
    )
    .map((ex) => ex.assignment_id);
  (
    await selectIn("student_answer", "question_id", "exam_assignment_id", blockedExamIds, "정정 중 문항")
  ).forEach((a) => excluded.add(String(a.question_id)));

  const incorrectQids = [
    ...new Set(
      incorrect
        .map((r) => r.question_id || qidByTq.get(String(r.tq_id)))
        .filter(Boolean)
        .map(String)
    ),
  ].filter((id) => !excluded.has(id));

  // ---- 반별 과제 분류 ----
  const today = getAcademyToday();
  const byClass: Record<string, PadClassTasks> = {};
  student.classes.forEach((className) => {
    const cid = classIdByName.get(className);
    const out: PadClassTasks = {
      regularExams: [],
      similarExams: [],
      hwList: [],
      overdueList: [],
      hasAnyExamCleared: false,
    };

    exams.forEach((ex) => {
      const master = one<any>(ex.exam_master);
      const type = String(master?.exam_type || "");
      if (isAdmissionAssignment(ex, master) || ex.status === "보류") return;

      const isWeekly = isWeeklyIncorrectExam(type, master?.title, master?.sub_title);
      const isPersonal =
        isWeekly || ["오답유사", "과제오답유사", "오답프린트", "오답", "미완료과제"].includes(type);
      const isOrphanClass = ex.class_id && !activeClassIds.has(ex.class_id);
      if (ex.class_id && cid && ex.class_id !== cid && !isPersonal && !isOrphanClass) return;

      const total = master?.total_questions || 0;
      const remain = Math.max(0, total - (solvedByExam.get(ex.assignment_id)?.size || 0));
      const autoFinal =
        (ex.status === "채점확정" && (ex.total_score === 100 || (total > 0 && remain === 0))) ||
        ((["오답유사", "과제오답유사", "과제", "과제프린트", "미완료과제"].includes(type) || isWeekly) &&
          total > 0 &&
          remain === 0 &&
          ex.status !== "제출완료");
      const status = autoFinal ? "최종완료" : ex.status || "미응시";
      const isDone = FINAL_STATUSES.includes(status);

      const isTestType =
        isWeekly || !["과제", "과제프린트", "미완료과제", "오답프린트", "오답"].includes(type);
      if (isTestType && !["미응시", "진행중", "대기"].includes(status)) out.hasAnyExamCleared = true;

      const item: PadPortalItem = {
        key: `exam:${ex.assignment_id}`,
        id: ex.assignment_id,
        title: cleanTitle(master?.title, student.name),
        remain,
        status,
        score: ex.total_score ?? null,
        type: "exam",
        exType: type,
      };

      if (["오답유사", "과제오답유사"].includes(type) || isWeekly) {
        if (!isDone && (!total || remain > 0)) out.similarExams.push(item);
      } else if (["오답프린트", "오답"].includes(type)) {
        // 통합 오답 프린트는 오답 박스에서 처리
      } else if (["과제", "과제프린트"].includes(type)) {
        if (!isDone && remain > 0) out.hwList.push(item);
      } else if (type === "미완료과제") {
        if (!isDone && remain > 0) out.overdueList.push(item);
      } else if (!isDone) {
        out.regularExams.push(item);
      }
    });

    homeworks.forEach((hw) => {
      if (hw.class_id && hw.class_id !== cid) return;
      if (hw.target_student_id && String(hw.target_student_id) !== String(sid)) return;
      const status = hwStatus.get(hw.homework_id) || "미제출";
      if (["제출완료", "보류", ...FINAL_STATUSES].includes(status)) return;
      const remain = Math.max(
        0,
        parseIdArray(hw.target_questions).length - (solvedByHw.get(hw.homework_id)?.size || 0)
      );
      if (remain === 0) return;
      const item: PadPortalItem = {
        key: `hw:${hw.homework_id}`,
        id: hw.homework_id,
        title: cleanTitle(hw.homework_title, student.name),
        remain,
        status,
        score: null,
        type: "hw",
      };
      (hw.due_date && hw.due_date < today ? out.overdueList : out.hwList).push(item);
    });

    byClass[className] = out;
  });

  return { byClass, incorrectQids };
}

// ---------------------------------------------------------------- 문항 불러오기

/** 화면에는 칠판 변환을 거친 HTML을, AI 채점·힌트에는 원문(questionPlain)을 씁니다. */
const textFields = (question: any, question2: any) => ({
  questionText: renderPadBoardHtml(question || "(문제 텍스트 없음)"),
  questionText2: renderPadBoardHtml(question2),
  questionPlain: [question, question2].filter(Boolean).join("\n"),
});

const mapQuestionRow = (row: any, hidden: Set<string>) => ({
  question_id: row.question_id,
  ...textFields(row.question, row.question_2),
  imageUrl: isQuestionImageHidden(hidden, row.question_id, 1) ? "" : getCleanUrl(row.image_url),
  image2Url: isQuestionImageHidden(hidden, row.question_id, 2) ? "" : getCleanUrl(row.image_2_url),
  options: safeParseOptions(row.options),
  answer: String(row.answer || "").trim(),
  explanation: row.explanation || row.solution || "",
  aiGradable: row.ai_gradable !== false,
  ...resolveHintFields({ row }),
  pageNum: row.page_number || row.final_printed_page || row.detected_page_num,
  questionNum: row.question_number,
});

/** 문제지에 저장된 이미지 배율. 진단·분기평가 고정 양식은 뷰어처럼 배율을 쓰지 않는다 */
function readExamImageScale(master: any): ExamImageScale | undefined {
  const layout = parseExamLayoutSettings(master.layout_settings);
  if (layout.isQuarterlyLock || ["입학테스트", "진단평가"].includes(master.exam_type)) return undefined;
  return parseImageScale(layout.imageScale);
}

/**
 * 문제지 뷰어와 같은 기준(문항에 저장된 너비 × 문제지 배율)으로 이미지 크기를 정해 문제 본문에 넣습니다.
 * 패드 문제 영역은 시험지의 한 단처럼 봅니다.
 */
async function applyExamImageSizes(questions: any[], rows: any[], scale?: ExamImageScale): Promise<any[]> {
  const slots = questions.map((q, i) => [
    { url: q.imageUrl as string, box: rows[i].image_box, n: 1 },
    { url: q.image2Url as string, box: rows[i].image_2_box, n: 2 },
  ]);
  if (scale) await preloadGlyphRatios(slots.flat().map((s) => s.url));
  if (scale && !isDefaultImageScale(scale)) {
    await preloadNaturalWidths(
      slots.flat().filter((s) => s.url && readBoxWidthPct(s.box) === null).map((s) => s.url)
    );
  }
  return questions.map((q, i) => ({
    ...q,
    questionText:
      q.questionText +
      slots[i]
        .filter((s) => s.url)
        .map((s) =>
          padQuestionImageHtml(
            s.url,
            getExamImageStyle({
              box: s.box,
              url: s.url,
              col: 2,
              split: 4,
              imgKey: `${normalizeExamQuestionId(q.question_id)}__img${s.n}`,
              scale,
              bodyFontPx: 16,
              fixedLayout: !scale,
            })
          )
        )
        .join(""),
    imageUrl: "",
    image2Url: "",
  }));
}

/** 학생이 이미 제출한 답과 채점 결과를 패드 시작 상태로 바꿉니다. */
function buildProgress(
  questions: any[],
  findAnswer: (q: any) => any,
  assignmentStatus: string,
  initialScore: number | null
): PadTaskProgress {
  const p: PadTaskProgress = {
    assignmentStatus,
    initialScore,
    remain: questions.length,
    studentAnswers: {},
    studentDrawings: {},
    keypadAnswers: {},
    answerModes: {},
    qBoxStatus: {},
    hintState: {},
    taHintState: {},
    correctSolvedCount: 0,
  };
  questions.forEach((q, i) => {
    const ans = findAnswer(q);
    if (!ans) return;
    const input = ans.student_input;
    if (input && input !== "미입력" && input !== "[손글씨 답안]") {
      p.studentAnswers[i] = input;
      if (String(input).startsWith("data:image")) {
        p.studentDrawings[i] = input;
        p.answerModes[i] = "pen";
      } else {
        p.keypadAnswers[i] = input;
        p.answerModes[i] = "keypad";
      }
    }
    const code = ans.grading_code;
    if (code === "O") p.qBoxStatus[i] = "correct_blue";
    else if (["TO", "RO", "TC"].includes(code)) p.qBoxStatus[i] = "correct_yellow";
    else if (["X", "TX", "B", "☆"].includes(code)) p.qBoxStatus[i] = "wrong_red";
    if (["O", "TO", "RO", "TC"].includes(code)) p.correctSolvedCount++;
  });
  p.remain = questions.length - p.correctSolvedCount;
  return p;
}

const pickAnswer = (rows: any[]) =>
  rows.reduce((best, a) => (shouldPreferAnswerCandidate(best, a) ? a : best), null);

export async function loadPadTask(params: {
  student: PadStudent;
  className: string;
  box: PadBoxKey;
  item: PadPortalItem | null;
  incorrectQids: string[];
}): Promise<{ task: PadTask; progress: PadTaskProgress }> {
  const { student, className, box, item, incorrectQids } = params;

  // 1) 통합 오답: 실제 포털은 여기서 프린트를 새로 생성하지만, 미리보기는 문항만 바로 불러옴
  if (box === "print") {
    const rowMap = await fetchQuestionsWithFallback(supabase, incorrectQids);
    const title = "[통합] 누적 오답 클리닉";
    const questions = incorrectQids.map((id, i) => ({
      index: i,
      uid: `pad_print_${i}_${id}`,
      source: title,
      bookType: "오답",
      assigned_score: 100 / incorrectQids.length,
      ...mapQuestionRow(resolveQuestionOrPlaceholder(rowMap, id, i + 1), new Set()),
    }));
    return {
      task: {
        key: "print",
        box,
        className,
        master: { title, sub_title: "누적 오답 모음", exam_type: "오답프린트" },
        questions,
      },
      progress: buildProgress(questions, () => null, "미응시", null),
    };
  }

  if (!item) throw new Error("수행할 항목이 없습니다.");

  // 2) 교재 과제
  if (item.type === "hw") {
    const { rows } = await resolvePendingHomeworkQuestions(supabase, student.id, [Number(item.id)]);
    const qids = [...new Set(rows.map((r: any) => r.question_id).filter(Boolean))];
    const [freshRows, answersRes] = await Promise.all([
      selectIn("question_db", "*", "question_id", qids, "문항"),
      supabase
        .from("student_homework_answer")
        .select("tq_id, student_input, grading_code, earned_score, is_correct, updated_at")
        .eq("homework_id", item.id)
        .eq("student_id", student.id),
    ]);
    const answers = unwrap(answersRes, "과제 답안") as any[];
    const freshById = new Map(freshRows.map((r) => [r.question_id, r]));
    const questions = rows.map((r: any, i: number) => {
      const raw = r.raw_metadata || {};
      const fresh: any = freshById.get(r.question_id) || {};
      return {
        index: i,
        uid: `pad_hw_${i}_${r.tq_id || r.question_id}`,
        tq_id: r.tq_id,
        question_id: r.question_id,
        source: r.homeworkTitle || "통합 과제",
        ...textFields(raw.question || r.question || fresh.question, fresh.question_2 || raw.question_2),
        imageUrl: getCleanUrl(raw.image_url || raw.imageUrl || r.image_url),
        image2Url: getCleanUrl(fresh.image_2_url || raw.image_2_url),
        options: safeParseOptions(raw.options || r.options),
        answer: String(r.answer || "").trim(),
        explanation: raw.explanation || raw.solution || "",
        ...resolveHintFields({ row: fresh, raw, bookType: r.bookType, isTextbookItem: true }),
        bookType: r.bookType,
        bookTitle: r.bookTitle,
        aiGradable: r.ai_gradable !== false,
        assigned_score: 100 / rows.length,
        pageNum: r.page_number || fresh.final_printed_page || fresh.detected_page_num || raw.page_number,
        questionNum: r.question_number || fresh.question_number || raw.question_number,
      };
    });
    return {
      task: {
        key: item.key,
        box,
        className,
        master: { title: item.title, exam_type: box === "overdue" ? "미완료과제" : "과제" },
        questions,
      },
      progress: buildProgress(
        questions,
        (q) => (q.tq_id ? pickAnswer(answers.filter((a) => String(a.tq_id) === String(q.tq_id))) : null),
        "미응시",
        null
      ),
    };
  }

  // 3) 시험지·프린트 배정
  const assignRes = await supabase
    .from("exam_assignment")
    .select("exam_id, status, total_score, exam_master(title, sub_title, exam_type, layout_settings)")
    .eq("assignment_id", item.id)
    .eq("student_id", student.id)
    .maybeSingle();
  if (assignRes.error) throw new Error(`시험지 배정 조회 실패: ${assignRes.error.message}`);
  const assign: any = assignRes.data;
  if (!assign?.exam_id) throw new Error("배정된 시험지를 찾을 수 없습니다.");
  const master: any = one(assign.exam_master) || {};

  const [itemsRes, answersRes] = await Promise.all([
    supabase
      .from("exam_item")
      .select("*, question_db(*)")
      .eq("exam_id", assign.exam_id)
      .order("sort_order", { ascending: true }),
    supabase
      .from("student_answer")
      .select("question_id, student_input, grading_code, earned_score, is_correct, attempt_number, updated_at")
      .eq("exam_assignment_id", item.id)
      .eq("student_id", student.id),
  ]);
  const answers = unwrap(answersRes, "시험 답안") as any[];
  const { uniqueItems } = dedupeExamItems(unwrap(itemsRes, "시험지 문항") as any[]);
  const missing = uniqueItems.filter((it: any) => !it.question_db).map((it: any) => it.question_id);
  const fallback = missing.length
    ? await fetchQuestionsWithFallback(supabase, missing)
    : new Map<string, any>();
  const { scoreByQuestionId, groupCount } = buildExamQuestionScoreMap(
    uniqueItems,
    master.layout_settings,
    master.exam_type,
    uniqueItems.length
  );
  const hidden = extractHiddenImageSet(master.layout_settings);
  const itemRows = uniqueItems.map(
    (it: any, i: number) => it.question_db || resolveQuestionOrPlaceholder(fallback, it.question_id, i + 1)
  );
  const mapped = itemRows.map((row: any, i: number) => {
    return {
      index: i,
      uid: `pad_exam_${i}_${row.question_id}`,
      source: master.title || "문제지",
      bookType: ["오답프린트", "오답"].includes(master.exam_type) ? "오답" : undefined,
      assigned_score:
        scoreByQuestionId.get(String(row.question_id)) ?? 100 / (groupCount || uniqueItems.length || 1),
      ...mapQuestionRow(row, hidden),
    };
  });
  const questions = await applyExamImageSizes(mapped, itemRows, readExamImageScale(master));

  return {
    task: { key: item.key, box, className, master: { ...master, title: item.title }, questions },
    progress: buildProgress(
      questions,
      (q) => pickAnswer(answers.filter((a) => String(a.question_id) === String(q.question_id))),
      item.status,
      assign.total_score ?? null
    ),
  };
}
