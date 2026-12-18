// src/app/(dashboard)/book-upload/page.tsx
"use client";

import React, { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import {
  ensureHashesAndRelinkExistingQuestions,
  buildV2PatchFields,
  extractV2QuestionColumns,
  getOfficialAnswerOverride,
  stripV2QuestionColumns,
  syncSeedMisconceptionsToDb,
} from "@/lib/questionV2Utils";

interface ParsedQuestion {
  question_id: string;
  question_number?: string | number;
  sub_num?: number;
  question?: string;
  answer?: string | null;
  final_printed_page?: string | number | null;
  detected_page_num?: number | null;
  difficulty?: string | null;
  problem_type?: string | null;
  taxonomy_id?: string | null;
  taxonomy_name?: string | null;
  sub_taxonomy_id?: string | null;
  sub_taxonomy_name?: string | null;
  thk_taxonomy_id?: string | null;
  thk_taxonomy_name?: string | null;
  solving_probability?: number | string | null;
  cognitive_level?: string | null;
  human_verified?: boolean;
  is_human_verified?: boolean;
  [key: string]: any;
}

interface TextbookQuestionInsert {
  book_id: string; 
  page_number: number;
  question_number: string;
  sub_num?: number;
  sub_sub_num?: number;
  sort_order?: number;
  answer: string | null;
  question_category: string;
  problem_type: string | null;
  question_id: string;
  difficulty: string | null;
  taxonomy_id: string | null;
  taxonomy_name: string | null;
  sub_taxonomy_id: string | null;
  sub_taxonomy_name: string | null;
  thk_taxonomy_id: string | null;
  thk_taxonomy_name: string | null;
  question: string | null;
  raw_metadata: Record<string, unknown>;
}

export default function BookUploadPage() {
  const router = useRouter();
  return (
    <div className="flex h-full items-center justify-center bg-slate-50 p-10">
      <div className="max-w-md rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
        <h1 className="text-lg font-extrabold text-slate-800">사용 종료된 구버전 업로더입니다</h1>
        <p className="mt-2 text-sm font-medium text-slate-500">
          모든 출판 교재 적재는 원고 업로더(로지카_원고_업로드.bat) 및 집필 원고 검수(/manuscript-review)로 통합되었습니다.
        </p>
        <button
          type="button"
          onClick={() => router.replace("/manuscript-review")}
          className="mt-5 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-indigo-700"
        >
          집필 원고 검수로 이동
        </button>
      </div>
    </div>
  );
}

export function LegacyBookUploadPage() {
  const router = useRouter();
  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);

  const [bookTitle, setBookTitle] = useState("");
  const [bookType, setBookType] = useState("주교재");
  const [targetSessions, setTargetSessions] = useState(12);
  const [editionCode, setEditionCode] = useState("2027_v1");

  const [fileData, setFileData] = useState<ParsedQuestion[] | null>(null);
  const [fileName, setFileName] = useState("");
  
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadLogs, setUploadLogs] = useState<string[]>([]);

  const [isDragOver, setIsDragOver] = useState(false);
  // 이미 존재하는 question_id에 대해 분류/난이도(+신규 V2 도형/발문) 메타데이터만 부분 업데이트할지 여부
  const [onlyUpdateTaxonomyForExisting, setOnlyUpdateTaxonomyForExisting] = useState(true);
  // 개편 교재: 동일 지문·정답 문항을 지문 해시(content_hash)로 기존 question_id 및 크롭 이미지에 자동 재연결
  const [autoRelinkByHash, setAutoRelinkByHash] = useState(true);
  // 개편 교재: 동일 교재명의 이전 판본(구판)을 덮어쓰지 않고 아카이브 동결 후 새 판본 book_id로 생성
  const [archivePreviousEdition, setArchivePreviousEdition] = useState(true);

  useEffect(() => {
    const checkAccess = async () => {
      const role = localStorage.getItem("logica_instructor_role") || "";
      const tId = localStorage.getItem("logica_tenant_id") || "";
      
      if (!role || !tId) {
        alert("로그인 정보가 없습니다.");
        router.replace("/home");
        return;
      }

      if (role === 'SUPER_ADMIN') {
        setIsAuthorized(true);
        return;
      }

      const { data, error } = await supabase
        .from('tenant_role_permissions')
        .select('allowed_menus')
        .eq('tenant_id', tId)
        .eq('role_name', role)
        .single();

      if (!error && data && data.allowed_menus.includes("/book-upload")) {
        setIsAuthorized(true);
      } else {
        alert("⛔ 교재 업로드 툴 접근 권한이 없습니다. 권한 관리 페이지에서 허용해주세요.");
        router.replace("/home");
      }
    };
    checkAccess();
  }, [router]);

  const addLog = (msg: string) => setUploadLogs(prev => [...prev, msg]);

  const processFile = (file: File) => {
    setFileName(file.name);
    setUploadLogs([]);
    
    let cleanName = file.name.normalize("NFC").replace(/\.json$/i, '');
    cleanName = cleanName.split('_Problems')[0].normalize("NFC").trim(); 
    
    setBookTitle(cleanName);

    if (cleanName.includes("워크북") || file.name.includes("워크북")) {
      setBookType("워크북");
    } else {
      setBookType("주교재");
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const json = JSON.parse(event.target?.result as string);
        if (Array.isArray(json)) {
          setFileData(json);
          addLog(`✅ 파일 로드 완료: 총 ${json.length}개의 문항 감지.`);
          addLog(`💡 추출된 기본 교재명: [${cleanName}]`);
        } else alert("유효하지 않은 JSON 형식입니다. 배열 형태여야 합니다.");
      } catch (err) { alert("JSON 파일 파싱 중 오류가 발생했습니다."); }
    };
    reader.readAsText(file);
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) processFile(file);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file && file.name.endsWith('.json')) {
      processFile(file);
    } else if (file) {
      alert("JSON 파일만 업로드 가능합니다.");
    }
  };

  const mapDifficulty = (diff: string | null | undefined) => {
    if (!diff) return null;
    const clean = diff.trim();
    if (clean === '중상') return '상';
    if (clean === '중하') return '중';
    const allowed = ['최상', '상', '중', '하', '최하'];
    return allowed.includes(clean) ? clean : null;
  };

  const safeInteger = (val: any, defaultVal: number | null = null) => {
    const parsed = parseInt(val, 10);
    return isNaN(parsed) ? defaultVal : parsed;
  };

  const processUpload = async () => {
    if (!fileData || fileData.length === 0) return alert("업로드할 데이터가 없습니다.");
    const normalizedBookTitle = bookTitle.normalize("NFC").trim();
    if (!normalizedBookTitle) return alert("교재 이름을 입력해주세요.");
    const normStr = (v: any): string | null => {
      if (v === null || v === undefined) return null;
      const s = String(v).normalize("NFC").trim();
      return s ? s : null;
    };

    setIsUploading(true);
    setUploadProgress(0);

    try {
      addLog(`🚀 [Step 0] 문항 지문 해시(content_hash) 산출 및 개편 이동 문항 매칭 검사 중...`);
      const { items: workingData, relinkedCount, hashSupported } =
        await ensureHashesAndRelinkExistingQuestions(supabase, fileData, autoRelinkByHash);
      if (autoRelinkByHash) {
        if (!hashSupported) {
          addLog(`ℹ️ DB에 아직 V2 content_hash 컬럼이 없어 지문 매칭을 건너뛰고 기본 모드로 진행합니다.`);
        } else if (relinkedCount > 0) {
          addLog(`🔗 기존 DB 동일 문항 ${relinkedCount}건 자동 재연결 완료! (구판 크롭 이미지·IRT 정답률 통계 승계)`);
        } else {
          addLog(`✅ 지문 해시 검사 완료 (기존 DB 중복 이동 문항 0건).`);
        }
      }

      addLog(`🚀 [Step 1] 마스터 DB(question_db)에 데이터 안전 동기화 시작...`);

      const allIds = workingData.map(q => q.question_id).filter(Boolean);
      const existingMasterIdSet = new Set<string>();
      const fetchChunkSize = 200;

      for (let i = 0; i < allIds.length; i += fetchChunkSize) {
        const chunkIds = allIds.slice(i, i + fetchChunkSize);
        const { data: existingMasterQs, error: fetchMasterErr } = await supabase
          .from('question_db')
          .select('question_id')
          .in('question_id', chunkIds);
        if (fetchMasterErr) throw new Error(`마스터 DB 기존 문항 조회 오류: ${fetchMasterErr.message}`);
        existingMasterQs?.forEach(q => existingMasterIdSet.add(q.question_id));
      }

      const existingMasterToPatch: ParsedQuestion[] = [];
      const newMasterToUpsert: ParsedQuestion[] = [];

      workingData.forEach((q) => {
        if (!q.question_id) return;
        if (onlyUpdateTaxonomyForExisting && existingMasterIdSet.has(q.question_id)) {
          existingMasterToPatch.push(q);
        } else {
          newMasterToUpsert.push(q);
        }
      });

      const chunkSize = 100;
      let step1Processed = 0;
      const step1Total = existingMasterToPatch.length + newMasterToUpsert.length;

      if (onlyUpdateTaxonomyForExisting && existingMasterToPatch.length > 0) {
        addLog(`🛠️ [Step 1] 마스터 DB 기존 문항 ${existingMasterToPatch.length}건: 본문·정답·이미지는 보존하고 분류/난이도 및 V2 도형·발문 메타만 부분 업데이트 중...`);
        const patchBatchSize = 25;
        for (let i = 0; i < existingMasterToPatch.length; i += patchBatchSize) {
          const batch = existingMasterToPatch.slice(i, i + patchBatchSize);
          await Promise.all(
            batch.map(async (q) => {
              const patchPayload: Record<string, any> = {
                taxonomy_id: q.taxonomy_id ?? null,
                taxonomy_name: q.taxonomy_name ?? null,
                sub_taxonomy_id: q.sub_taxonomy_id ?? null,
                sub_taxonomy_name: q.sub_taxonomy_name ?? null,
                thk_taxonomy_id: q.thk_taxonomy_id ?? null,
                thk_taxonomy_name: q.thk_taxonomy_name ?? null,
                difficulty: mapDifficulty(q.difficulty),
                solving_probability: safeInteger(q.solving_probability),
                cognitive_level: q.cognitive_level ?? null,
                problem_type: q.problem_type ?? null,
                updated_at: new Date().toISOString(),
              };
              Object.assign(patchPayload, buildV2PatchFields(q, normalizedBookTitle));
              if (q.image_url && String(q.image_url).trim() !== "" && String(q.image_url) !== "null") {
                patchPayload.image_url = q.image_url;
              }
              if (q.image_2_url && String(q.image_2_url).trim() !== "" && String(q.image_2_url) !== "null") {
                patchPayload.image_2_url = q.image_2_url;
              }
              if (q.question_2 !== undefined && q.question_2 !== null && String(q.question_2).trim() !== "" && String(q.question_2) !== "null") {
                patchPayload.question_2 = q.question_2;
                if (q.question !== undefined && q.question !== null) {
                  patchPayload.question = q.question;
                }
              }
              if (q.image_box) patchPayload.image_box = q.image_box;
              if (q.image_2_box) patchPayload.image_2_box = typeof q.image_2_box === "object" ? JSON.stringify(q.image_2_box) : q.image_2_box;
              if (q.answer_image_url && String(q.answer_image_url).trim() !== "" && String(q.answer_image_url) !== "null") {
                patchPayload.answer_image_url = q.answer_image_url;
              }

              let { error: patchErr } = await supabase
                .from('question_db')
                .update(patchPayload)
                .eq('question_id', q.question_id);

              if (patchErr) {
                const fallbackPatch = stripV2QuestionColumns(patchPayload);
                const retry = await supabase
                  .from('question_db')
                  .update(fallbackPatch)
                  .eq('question_id', q.question_id);
                patchErr = retry.error;
              }

              if (patchErr) throw new Error(`마스터 DB 부분 업데이트 오류 (${q.question_id}): ${patchErr.message}`);
            })
          );
          step1Processed += batch.length;
          setUploadProgress(Math.round((step1Processed / (step1Total || 1)) * 40));
        }
      }

      if (newMasterToUpsert.length > 0) {
        const masterDbData = newMasterToUpsert.map((q) => ({
          question_id: q.question_id,
          item_id: q.item_id || null,
          pdf_source: normStr(q.pdf_source),
          detected_page_num: typeof q.detected_page_num === 'number' ? q.detected_page_num : null,
          final_printed_page: q.final_printed_page ? String(q.final_printed_page) : null,
          question_number: q.question_number ? String(q.question_number) : null,
          sub_num: typeof q.sub_num === 'number' ? q.sub_num : 0,
          sub_sub_num: typeof q.sub_sub_num === 'number' ? q.sub_sub_num : 0,
          problem_type: q.problem_type || null,
          difficulty: mapDifficulty(q.difficulty), 
          solving_probability: safeInteger(q.solving_probability),
          question: q.question || "",
          question_2: q.question_2 || null,
          answer: q.answer || null,
          step_1_concept: q.step_1_concept || null,
          step_2_approach: q.step_2_approach || null,
          step_3_process: q.step_3_process || null,
          step_4_conclusion: q.step_4_conclusion || null,
          image_url: q.image_url || null,
          image_2_url: q.image_2_url || null,
          image_box: q.image_box || null,
          image_2_box: typeof q.image_2_box === "object" && q.image_2_box ? JSON.stringify(q.image_2_box) : (q.image_2_box || null),
          answer_image_url: q.answer_image_url || null,
          answer_image_2_url: q.answer_image_2_url || null,
          answer_image_box: q.answer_image_box || null,
          taxonomy_id: q.taxonomy_id || null,
          taxonomy_name: q.taxonomy_name || null,
          sub_taxonomy_id: q.sub_taxonomy_id || null,
          sub_taxonomy_name: q.sub_taxonomy_name || null,
          cognitive_level: q.cognitive_level || null,
          is_human_verified: q.human_verified === true || q.is_human_verified === true,
          thk_taxonomy_id: q.thk_taxonomy_id || null,
          thk_taxonomy_name: q.thk_taxonomy_name || null,
          book_name: normStr(q.book_name) || normalizedBookTitle,
          source_book_name: normStr(q.source_book_name) || normStr(q.book_name) || normalizedBookTitle,
          ...extractV2QuestionColumns(q, normalizedBookTitle, true),
          updated_at: new Date().toISOString()
        }));

        for (let i = 0; i < masterDbData.length; i += chunkSize) {
          const chunk = masterDbData.slice(i, i + chunkSize);
          let { error: upsertErr } = await supabase.from('question_db').upsert(chunk, { onConflict: 'question_id' });
          if (upsertErr) {
            const legacyChunk = chunk.map((row) => stripV2QuestionColumns(row));
            const retry = await supabase.from('question_db').upsert(legacyChunk, { onConflict: 'question_id' });
            upsertErr = retry.error;
          }
          if (upsertErr) throw new Error(`마스터 DB 병합 오류: ${upsertErr.message}`);
          step1Processed += chunk.length;
          setUploadProgress(Math.round((step1Processed / (step1Total || 1)) * 40)); 
        }
      }

      const seededMisconceptions = await syncSeedMisconceptionsToDb(supabase, workingData);
      if (seededMisconceptions > 0) {
        addLog(`🧠 대표 오답 패턴 사전(question_misconception_pattern) 시드 ${seededMisconceptions}건 동기화 완료.`);
      }
      addLog(`✅ [Step 1 완료] 마스터 DB 업데이트 완료 (신규/전체병합 ${newMasterToUpsert.length}건, 부분업데이트 ${existingMasterToPatch.length}건).`);

      // 최고관리자 외 계정이 교재 일괄 업로드를 수행한 경우 감사 로그 기록 (서버에서 최고관리자는 자동 제외)
      try {
        const { data: sData } = await supabase.auth.getSession();
        const tok = sData.session?.access_token;
        await fetch("/api/question-audit-logs", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
          },
          body: JSON.stringify({
            entries: [
              {
                questionId: "*",
                changeKind: "BULK_UPLOAD",
                actionLabel: `교재 DB 업로드 (신규/병합 ${newMasterToUpsert.length}건 · 부분수정 ${existingMasterToPatch.length}건)`,
                sourceScreen: "/book-upload",
                sourceLabel: "교재 DB 업로드",
                changedFields: ["book_name", "question"],
                oldValues: {},
                newValues: {
                  book_name: normalizedBookTitle,
                  question: `신규/병합 ${newMasterToUpsert.length}건 / 부분수정 ${existingMasterToPatch.length}건`,
                },
                questionSnapshot: {
                  book_name: normalizedBookTitle,
                  source_book_name: normalizedBookTitle,
                  page_number: null,
                  question_number: null,
                  sub_num: 0,
                  taxonomy_id: null,
                  taxonomy_name: null,
                  difficulty: null,
                  content_locked: false,
                },
              },
            ],
          }),
        });
      } catch {}

      addLog(`🚀 [Step 2] 교재 골격(textbook) 및 판본(${editionCode.trim() || '2026_v1'}) 확인 중...`);
      const cleanEdition = editionCode.trim() || "2026_v1";
      let currentBookId: string; 
      const existingTqMap: Record<string, number> = {};

      // V2 판본 컬럼 지원 여부 확인 조회
      const { data: sameTitleBooks, error: v2BookCheckErr } = await supabase
        .from('textbook')
        .select('book_id, edition_code, root_book_id, is_archived')
        .eq('title', normalizedBookTitle)
        .eq('book_type', bookType);

      if (!v2BookCheckErr && Array.isArray(sameTitleBooks)) {
        const exactEditionBook = sameTitleBooks.find((b: any) => String(b.edition_code || '2026_v1') === cleanEdition);
        const olderBooks = sameTitleBooks.filter((b: any) => String(b.edition_code || '2026_v1') !== cleanEdition);

        if (exactEditionBook) {
          if (!confirm(`이미 '${normalizedBookTitle}' [${cleanEdition}] 판본이 존재합니다.\n해당 판본 내에서 변경사항을 갱신하고 새 문항을 추가하시겠습니까?`)) {
            setIsUploading(false); return;
          }
          currentBookId = exactEditionBook.book_id;
          const { data: existingQs } = await supabase.from('textbook_question').select('tq_id, question_id').eq('book_id', currentBookId);
          existingQs?.forEach((q: any) => { if (q.question_id) existingTqMap[q.question_id] = q.tq_id; });
          addLog(`✅ 동일 판본(${cleanEdition}) 감지됨. 기존 수록 문항 ${Object.keys(existingTqMap).length}개 로드 완료.`);
        } else {
          const rootId = olderBooks[0]?.root_book_id || olderBooks[0]?.book_id || null;
          if (archivePreviousEdition && olderBooks.length > 0) {
            const activeOldIds = olderBooks.filter((b: any) => !b.is_archived).map((b: any) => b.book_id);
            if (activeOldIds.length > 0) {
              await supabase
                .from('textbook')
                .update({ is_archived: true, archived_at: new Date().toISOString() })
                .in('book_id', activeOldIds);
              addLog(`📦 구판 교재 ${activeOldIds.length}건을 안전하게 아카이브 동결했습니다 (기존 학생 숙제·오답 이력 100% 보존).`);
            }
          }
          const { data: newBook, error: insertBookErr } = await supabase
            .from('textbook')
            .insert({
              title: normalizedBookTitle,
              book_type: bookType,
              target_sessions: targetSessions,
              tenant_id: null,
              edition_code: cleanEdition,
              root_book_id: rootId ? String(rootId) : null,
              is_archived: false,
            })
            .select('book_id')
            .single();

          if (insertBookErr || !newBook) throw new Error(`개편 교재 생성 실패: ${insertBookErr?.message}`);
          currentBookId = newBook.book_id;
          if (!rootId) {
            await supabase.from('textbook').update({ root_book_id: String(currentBookId) }).eq('book_id', currentBookId);
          }
          addLog(`✅ [Step 2 완료] 새 판본(${cleanEdition}) 교재 골격 생성 완료!`);
        }
      } else {
        // V2 SQL 미적용 환경 하위 호환 폴백
        const { data: existingBook, error: checkErr } = await supabase.from('textbook').select('book_id').eq('title', normalizedBookTitle).eq('book_type', bookType).maybeSingle();
        if (checkErr) throw new Error("교재 중복 확인 오류");

        if (existingBook) {
          if (!confirm(`이미 '${bookTitle}' 교재가 존재합니다.\n기존 문항을 삭제하지 않고 변경사항은 덮어쓰며, 새 문항은 이어서 추가하시겠습니까?`)) { 
            setIsUploading(false); return; 
          }
          currentBookId = existingBook.book_id;
          const { data: existingQs } = await supabase.from('textbook_question').select('tq_id, question_id').eq('book_id', currentBookId);
          if (existingQs) {
            existingQs.forEach(q => {
              if (q.question_id) existingTqMap[q.question_id] = q.tq_id;
            });
          }
          addLog(`✅ 기존 교재 감지됨. 기존 문항 ${Object.keys(existingTqMap).length}개 로드 완료.`);
        } else {
          const { data: newBook, error: insertBookErr } = await supabase.from('textbook').insert({
              title: normalizedBookTitle, 
              book_type: bookType, 
              target_sessions: targetSessions, 
              tenant_id: null 
          }).select('book_id').single();
          
          if (insertBookErr || !newBook) throw new Error(`교재 생성 실패: ${insertBookErr?.message}`);
          currentBookId = newBook.book_id;
          addLog(`✅ [Step 2 완료] 전 지점 공용 교재 골격 새롭게 세팅 완료`);
        }
      }
      
      setUploadProgress(50);

      addLog(`🚀 [Step 3] 교재-문항 매핑 데이터 갱신 중...`);
      
      const toInsert: TextbookQuestionInsert[] = [];
      const toUpdate: (TextbookQuestionInsert & { tq_id: number })[] = [];

      workingData.forEach((q, idx) => {
        let pageNum = parseInt(String(q.final_printed_page) || "");
        if (isNaN(pageNum)) pageNum = q.detected_page_num || 0;
        const qNumberStr = q.question_number ? String(q.question_number) : '0';

        const payload: TextbookQuestionInsert = {
          book_id: currentBookId,
          page_number: pageNum,
          question_number: qNumberStr,
          sub_num: typeof q.sub_num === 'number' ? q.sub_num : safeInteger(q.sub_num, 0) ?? 0,
          sub_sub_num: typeof q.sub_sub_num === 'number' ? q.sub_sub_num : safeInteger(q.sub_sub_num, 0) ?? 0,
          sort_order: (idx + 1) * 10,
          answer: q.answer || null,
          question_category: '일반',
          problem_type: q.problem_type || null,
          question_id: q.question_id, 
          difficulty: mapDifficulty(q.difficulty),
          taxonomy_id: q.taxonomy_id || null,
          taxonomy_name: q.taxonomy_name || null,
          sub_taxonomy_id: q.sub_taxonomy_id || null,
          sub_taxonomy_name: q.sub_taxonomy_name || null,
          thk_taxonomy_id: q.thk_taxonomy_id || null,
          thk_taxonomy_name: q.thk_taxonomy_name || null,
          question: q.question || null,
          raw_metadata: q as Record<string, unknown>
        };

        if (existingTqMap[q.question_id]) {
          toUpdate.push({ ...payload, tq_id: existingTqMap[q.question_id] });
        } else {
          toInsert.push(payload);
        }
      });

      let processedCount = 0;
      const totalCount = toInsert.length + toUpdate.length;

      if (toUpdate.length > 0) {
        addLog(
          onlyUpdateTaxonomyForExisting
            ? `🛠️ 기존 교재 문항 ${toUpdate.length}개: 정답·본문·페이지 정보는 보존하고 분류/난이도 항목만 부분 업데이트 진행 중...`
            : `🔄 기존 문항 덮어쓰기(Update) ${toUpdate.length}개 진행 중...`
        );
        const updateChunkSize = 50; 
        for (let i = 0; i < toUpdate.length; i += updateChunkSize) {
          const chunk = toUpdate.slice(i, i + updateChunkSize);
          await Promise.all(chunk.map(async (item) => {
            const { tq_id, ...updateData } = item;
            if (onlyUpdateTaxonomyForExisting) {
              const partialTqPayload: Record<string, any> = {
                taxonomy_id: updateData.taxonomy_id,
                taxonomy_name: updateData.taxonomy_name,
                sub_taxonomy_id: updateData.sub_taxonomy_id,
                sub_taxonomy_name: updateData.sub_taxonomy_name,
                thk_taxonomy_id: updateData.thk_taxonomy_id,
                thk_taxonomy_name: updateData.thk_taxonomy_name,
                difficulty: updateData.difficulty,
                problem_type: updateData.problem_type,
              };
              // 공식 정답지로 교정된 정답은 교재 수록 문항(textbook_question.answer)에도 반영 (숙제 채점이 이 값을 씁니다)
              const officialTqAnswer = getOfficialAnswerOverride(updateData.raw_metadata as Record<string, any>);
              if (officialTqAnswer) partialTqPayload.answer = officialTqAnswer;
              const { error: tqUpdateErr } = await supabase
                .from('textbook_question')
                .update(partialTqPayload)
                .eq('tq_id', tq_id);

              if (tqUpdateErr) {
                // 만약 textbook_question 테이블에 아직 신규 분류명/부분류 컬럼이 없는 경우 기본 분류/난이도 4개 컬럼만 안전하게 업데이트
                await supabase
                  .from('textbook_question')
                  .update({
                    taxonomy_id: updateData.taxonomy_id,
                    thk_taxonomy_id: updateData.thk_taxonomy_id,
                    difficulty: updateData.difficulty,
                    problem_type: updateData.problem_type,
                  })
                  .eq('tq_id', tq_id);
              }
            } else {
              const { error: fullUpdateErr } = await supabase
                .from('textbook_question')
                .update(updateData)
                .eq('tq_id', tq_id);

              if (fullUpdateErr) {
                const { taxonomy_name, sub_taxonomy_id, sub_taxonomy_name, thk_taxonomy_name, sub_num, sub_sub_num, sort_order, ...fallbackData } = updateData;
                await supabase.from('textbook_question').update(fallbackData).eq('tq_id', tq_id);
              }
            }
          }));
          processedCount += chunk.length;
          setUploadProgress(50 + Math.round((processedCount / totalCount) * 50));
        }
      }

      if (toInsert.length > 0) {
        addLog(`➕ 신규 문항 이어붙이기(Insert) ${toInsert.length}개 진행 중...`);
        for (let i = 0; i < toInsert.length; i += chunkSize) {
          const chunk = toInsert.slice(i, i + chunkSize);
          const { error: insertQErr } = await supabase.from('textbook_question').insert(chunk as any);
          if (insertQErr) {
            // 만약 textbook_question 테이블에 아직 신규 컬럼이 없는 경우 호환 컬럼만으로 재시도
            const fallbackChunk = chunk.map(({ taxonomy_name, sub_taxonomy_id, sub_taxonomy_name, thk_taxonomy_name, sub_num, sub_sub_num, sort_order, ...rest }) => rest);
            const { error: retryErr } = await supabase.from('textbook_question').insert(fallbackChunk as any);
            if (retryErr) throw new Error(`문항 이어붙이기 오류: ${retryErr.message}`);
          }
          
          processedCount += chunk.length;
          setUploadProgress(50 + Math.round((processedCount / totalCount) * 50));
        }
      }

      try {
        const prevPending = JSON.parse(sessionStorage.getItem("logica_pending_new_workbooks") || "[]");
        const nextPending = Array.from(new Set([...(Array.isArray(prevPending) ? prevPending : []), normalizedBookTitle]));
        sessionStorage.setItem("logica_pending_new_workbooks", JSON.stringify(nextPending));
        sessionStorage.removeItem("logica_factory_stats_cache_v1");
      } catch {}

      addLog(`🎉 모든 업로드 과정이 완벽하게 종료되었습니다!`);
      alert(`✅ 성공적으로 공용 교재 처리가 완료되었습니다!\n교재명: ${bookTitle}\n새로 추가됨: ${toInsert.length}개\n기존 업데이트됨: ${toUpdate.length}개${onlyUpdateTaxonomyForExisting && toUpdate.length > 0 ? ' (분류/난이도 항목만 부분 업데이트)' : ''}`);
      
      setFileData(null); setFileName(""); setBookTitle("");
      const fileInput = document.getElementById('jsonFileInput') as HTMLInputElement;
      if (fileInput) fileInput.value = '';

    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : "알 수 없는 오류";
      addLog(`❌ 시스템 오류: ${errorMessage}`);
      alert(`업로드 중단:\n${errorMessage}`);
    } finally {
      setIsUploading(false);
    }
  };

  if (isAuthorized === null) return <div className="p-10 text-center font-bold text-slate-400">권한 확인 중...</div>;
  if (isAuthorized === false) return null;

  return (
    <div className="flex flex-col h-full bg-slate-50 font-pretendard p-6 overflow-hidden items-center">
      {/* 🌟 크기 통일: w-full max-w-4xl */}
      <div className="w-full max-w-4xl bg-white rounded-2xl border border-slate-200 shadow-sm flex flex-col mt-4 overflow-hidden h-[calc(100vh-6rem)]">
        
        <div className="bg-brand p-6 text-white shrink-0">
          <h1 className="text-2xl font-bold flex items-center gap-2">
            <span>🚀</span> 통합 교재(Textbook) 일괄 업로드
          </h1>
          <p className="text-blue-200 text-sm mt-2 font-medium">
            마스터 문제은행(<code>question_db</code>)과 교재 구조(<code>textbook_question</code>)를 한 번에 묶어서 안전하게 처리합니다.
          </p>
        </div>

        <div className="p-8 space-y-6 flex-1 overflow-y-auto custom-scroll">
          
          <div className="p-4 bg-blue-50 border border-blue-200 rounded-xl">
            <h3 className="text-blue-800 font-bold text-sm mb-1">💡 스마트 이어붙이기 작동 방식</h3>
            <ul className="text-xs text-blue-700 list-disc list-inside ml-4 space-y-1">
              <li>제출된 JSON은 먼저 <b>마스터 DB에 병합(Upsert)</b>되어 최신 상태로 갱신됩니다.</li>
              <li>교재 이름이 같다면 기존 데이터를 날리지 않고 <b>신규 문항만 꼬리에 이어붙입니다(Append).</b></li>
              <li>만약 교재 내에 이미 존재하는 UUID 문항이 다시 업로드되면 내용만 <b>최신 버전으로 업데이트(Update)</b> 합니다.</li>
            </ul>
            <label className="mt-3 pt-3 border-t border-blue-200 flex items-start gap-2.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={onlyUpdateTaxonomyForExisting}
                onChange={(e) => setOnlyUpdateTaxonomyForExisting(e.target.checked)}
                className="mt-0.5 w-4 h-4 accent-indigo-600 rounded cursor-pointer"
              />
              <span className="text-xs text-slate-800 font-bold leading-relaxed">
                🔒 이미 존재하는 <code className="text-indigo-700">question_id</code>는 기존 정답·문제 텍스트·페이지 정보를 유지하고 <span className="text-indigo-700 underline">교재/마스터 분류·난이도 및 V2 도형(visual_spec)·발문(tutor_hints) 메타만 업데이트</span>하기
              </span>
            </label>
            <label className="mt-2.5 pt-2.5 border-t border-blue-200 flex items-start gap-2.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={autoRelinkByHash}
                onChange={(e) => setAutoRelinkByHash(e.target.checked)}
                className="mt-0.5 w-4 h-4 accent-indigo-600 rounded cursor-pointer"
              />
              <span className="text-xs text-slate-800 font-bold leading-relaxed">
                🔗 <span className="text-indigo-700">개편 이동 문항 자동 승계 (content_hash)</span>: 다른 교재에서 섞여 들어와 페이지·번호만 바뀐 동일 문항은 새 UUID 대신 기존 <code className="text-indigo-700">question_id</code>·크롭 이미지·IRT 정답률을 그대로 이어받기
              </span>
            </label>
            <label className="mt-2.5 pt-2.5 border-t border-blue-200 flex items-start gap-2.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={archivePreviousEdition}
                onChange={(e) => setArchivePreviousEdition(e.target.checked)}
                className="mt-0.5 w-4 h-4 accent-indigo-600 rounded cursor-pointer"
              />
              <span className="text-xs text-slate-800 font-bold leading-relaxed">
                📦 <span className="text-indigo-700">구판 학생 이력 보호 (아카이브 분리)</span>: 같은 이름의 구판 교재가 있을 때 덮어쓰지 않고 구판을 동결(<code>is_archived=true</code>)한 뒤 새 판본(<code>edition_code</code>) 교재로 분리 생성하기
              </span>
            </label>
          </div>

          <div>
            <label className="block text-sm font-bold text-slate-700 mb-2">1. 파싱된 교재 JSON 파일 등록 (드래그 앤 드롭 지원)</label>
            <div 
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              onClick={() => document.getElementById('jsonFileInput')?.click()}
              className={`mt-2 flex flex-col items-center justify-center p-8 border-2 border-dashed rounded-xl transition-all cursor-pointer ${
                isDragOver ? 'border-indigo-500 bg-indigo-50 scale-[1.02]' : 'border-slate-300 bg-slate-50 hover:bg-slate-100 hover:border-slate-400'
              }`}
            >
              <input id="jsonFileInput" type="file" accept=".json" onChange={handleFileUpload} className="hidden" />
              <div className="text-4xl mb-3">{isDragOver ? '📂' : '📄'}</div>
              <p className="text-slate-600 font-bold mb-1">여기로 JSON 파일을 드래그하거나 클릭하세요</p>
              <div className="text-xs text-slate-500 font-medium h-4 mt-1">
                {fileName ? <span className="text-indigo-600 font-bold bg-indigo-100 px-2 py-1 rounded">{fileName} ({fileData?.length}문항)</span> : "선택된 파일이 없습니다."}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-5 pt-4 border-t border-slate-100">
            <div className="col-span-2">
              <label className="block text-sm font-bold text-slate-700 mb-2">2. 교재 공식 명칭 <span className="text-xs bg-indigo-100 text-indigo-700 px-1.5 py-0.5 rounded ml-1 font-bold">전국 공용 자동 설정</span></label>
              <input 
                type="text" value={bookTitle} onChange={(e) => setBookTitle(e.target.value)} 
                placeholder="파일을 올리면 자동으로 추출됩니다."
                className="w-full px-4 py-3 rounded-xl border border-slate-300 font-bold text-slate-800 focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 shadow-sm transition-all" 
              />
              <p className="text-xs text-slate-500 mt-1.5 ml-1">※ 파일명에서 자동 추출된 이름입니다. 이 이름이 교재와 문항 전체에 일괄 적용됩니다.</p>
            </div>
            
            <div>
              <label className="block text-sm font-bold text-slate-700 mb-2">교재 분류</label>
              <select value={bookType} onChange={(e) => setBookType(e.target.value)} className="w-full px-4 py-3 rounded-xl border border-slate-300 font-bold text-slate-800 focus:outline-none focus:border-indigo-500 shadow-sm">
                <option value="주교재">주교재</option>
                <option value="워크북">워크북</option>
                <option value="부교재">부교재</option>
              </select>
            </div>

            <div>
              <label className="block text-sm font-bold text-slate-700 mb-2">권장 커리큘럼 회차</label>
              <div className="relative">
                <input type="number" value={targetSessions} onChange={(e) => setTargetSessions(parseInt(e.target.value) || 1)} className="w-full px-4 py-3 rounded-xl border border-slate-300 font-bold text-slate-800 focus:outline-none focus:border-indigo-500 shadow-sm" />
                <span className="absolute right-4 top-1/2 -translate-y-1/2 font-bold text-slate-400">회차</span>
              </div>
            </div>

            <div className="col-span-2">
              <label className="block text-sm font-bold text-slate-700 mb-2">
                교재 판본 코드 (<code>edition_code</code>)
                <span className="text-xs bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded ml-1.5 font-bold">개편 분리 관리</span>
              </label>
              <input
                type="text"
                value={editionCode}
                onChange={(e) => setEditionCode(e.target.value)}
                placeholder="예: 2027_v1"
                className="w-full px-4 py-2.5 rounded-xl border border-slate-300 font-bold text-slate-800 focus:outline-none focus:border-indigo-500 shadow-sm"
              />
              <p className="text-xs text-slate-500 mt-1 ml-1">※ 기존 교재 기본 판본은 <code>2026_v1</code>이며, 개편 신판은 <code>2027_v1</code> 등으로 구분하면 기존 출제 이력과 섞이지 않습니다.</p>
            </div>
          </div>

          <div className="bg-slate-900 rounded-xl p-4 h-32 overflow-y-auto custom-scroll font-mono text-xs text-emerald-400 shadow-inner">
            {uploadLogs.length === 0 ? <span className="text-slate-600">시스템 대기 중... JSON 파일을 로드해주세요.</span>
            : uploadLogs.map((log, i) => <div key={i} className="mb-1">{`> ${log}`}</div>)}
          </div>
        </div>

        <div className="p-6 bg-slate-50 border-t border-slate-200 shrink-0">
          {isUploading && (
            <div className="mb-4">
              <div className="flex justify-between text-xs font-bold text-indigo-700 mb-1">
                <span>데이터베이스 동기화 및 맵핑 중...</span>
                <span>{uploadProgress}%</span>
              </div>
              <div className="w-full bg-indigo-100 rounded-full h-2.5 overflow-hidden shadow-inner">
                <div className="bg-indigo-600 h-2.5 rounded-full transition-all duration-300" style={{ width: `${uploadProgress}%` }}></div>
              </div>
            </div>
          )}
          
          <button 
            onClick={processUpload} disabled={!fileData || isUploading}
            className={`w-full py-4 rounded-xl font-bold text-lg transition-all shadow-md flex items-center justify-center gap-2
              ${!fileData ? 'bg-slate-200 text-slate-400 cursor-not-allowed' : isUploading ? 'bg-indigo-400 text-white cursor-wait' : 'bg-brand hover:bg-blue-900 text-white active:scale-[0.98]'}`}
          >
            {isUploading ? "데이터 동기화 진행 중..." : "🚀 완벽하게 교재 및 문항 일괄 등록 시작"}
          </button>
        </div>

      </div>
    </div>
  );
}