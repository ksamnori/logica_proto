// src/app/api/async-jobs/meeting-audio/route.ts
import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import OpenAI from "openai";
import {
  ASYNC_ARTIFACTS_BUCKET,
  authenticateStaffRequest,
  enqueueAndScheduleAsyncJob,
  getAsyncQueueSupabaseAdmin,
} from "@/lib/asyncJobQueueServer";
import {
  isClovaUnsupportedFormatError,
  transcribeWithOpenAiWhisperFallback,
} from "@/lib/whisperFallbackServer";

export const runtime = "nodejs";
export const maxDuration = 300;

const MEETING_AUDIO_TEMP_BUCKET = "meeting_audio_temp";

interface ClovaSpeakerInfo {
  name?: string;
}

interface ClovaSegmentRaw {
  speaker?: ClovaSpeakerInfo;
  text?: string;
  start?: number;
  end?: number;
}

const ACADEMY_MINUTES_SYSTEM_PROMPT = `너는 학원(Academy) 운영 및 학습 관리 시스템(LMS) 'Logica'의 최고 수준 AI 회의록 분석 비서야.
제공되는 텍스트는 [주간 강사 회의]의 음성 인식(STT) 기록이야.
아래의 JSON 포맷 규칙에 맞춰서 회의 내용을 분석하고 구조화해 줘. 텍스트 외의 다른 말은 절대 덧붙이지 마.

[분석 지침]
1. summary: 회의 전체의 핵심 논의 사항을 3~4줄로 요약해.
2. decisions: 회의에서 최종적으로 확정된 규칙이나 결정 사항을 배열로 나열해.
3. tasks: 회의 중 누군가에게 지시되거나 합의된 '업무(Action Item)'를 모두 추출해.
   - assignee: 담당자 이름 (명확하지 않으면 '미정')
   - role: 담당자의 역할 (homeroom_teacher, assistant, director, sub_director, unknown 중 택 1)
   - task_type: 업무의 종류 (incorrect_answer_print, grading, consult, general 중 택 1. 오답 관련 언급 시 무조건 incorrect_answer_print)
   - description: 구체적인 업무 내용 요약
   - deadline: 기한이 언급되었다면 추출 (없으면 null)

[출력 포맷 (반드시 유효한 JSON 형식일 것)]
{
  "summary": "...",
  "decisions": ["...", "..."],
  "tasks": [
    {
      "assignee": "...",
      "role": "...",
      "task_type": "...",
      "description": "...",
      "deadline": "..."
    }
  ]
}`;

const HQ_MINUTES_SYSTEM_PROMPT = `너는 기업 본부(HQ) 통합 그룹웨어의 전문 AI 회의록 분석 비서야.
제공되는 텍스트는 본부 임직원 회의의 화자 분리 음성 인식(STT) 기록이야.
아래 JSON 포맷 규칙에 맞춰 회의 내용을 정확하고 간결하게 구조화해 줘. JSON 외의 다른 설명은 절대 덧붙이지 마.

[분석 지침]
1. summary: 회의 전체의 핵심 논의 배경과 결론을 3~5문장으로 명확하게 요약해.
2. decisions: 회의에서 최종 합의·결정된 사항을 개조식 문장 배열로 정리해. (없으면 빈 배열 [])
3. tasks: 회의 중 특정 담당자나 부서에 배정된 후속 실행 과제(Action Item)를 모두 추출해. (없으면 빈 배열 [])
   - assignee: 담당자 이름 또는 부서명 (명확하지 않으면 '미정')
   - role: "general"
   - task_type: "general"
   - description: 구체적인 후속 업무 내용
   - deadline: 언급된 기한이 있으면 기재 (없으면 null)

[출력 포맷 (반드시 유효한 JSON 형식일 것)]
{
  "summary": "...",
  "decisions": ["...", "..."],
  "tasks": [
    {
      "assignee": "...",
      "role": "general",
      "task_type": "general",
      "description": "...",
      "deadline": "..."
    }
  ]
}`;

let audioBucketVerified = false;

async function ensureMeetingAudioBucket(
  supabaseAdmin: SupabaseClient
): Promise<string> {
  if (audioBucketVerified) return MEETING_AUDIO_TEMP_BUCKET;
  try {
    const { data: existing, error: getErr } = await supabaseAdmin.storage.getBucket(
      MEETING_AUDIO_TEMP_BUCKET
    );
    if (existing && !getErr) {
      await supabaseAdmin.storage
        .updateBucket(MEETING_AUDIO_TEMP_BUCKET, {
          public: false,
          fileSizeLimit: 52_428_800,
        })
        .catch(() => {});
      audioBucketVerified = true;
      return MEETING_AUDIO_TEMP_BUCKET;
    }
    const { error: createErr } = await supabaseAdmin.storage.createBucket(
      MEETING_AUDIO_TEMP_BUCKET,
      { public: false, fileSizeLimit: 52_428_800 }
    );
    if (!createErr || /already exists|duplicate/i.test(createErr.message || "")) {
      audioBucketVerified = true;
      return MEETING_AUDIO_TEMP_BUCKET;
    }
  } catch {
    // fallback to default bucket
  }
  return ASYNC_ARTIFACTS_BUCKET;
}

function resolveClovaCredentials(isHqScope: boolean): {
  invokeUrl: string;
  secretKey: string;
} {
  const rawInvokeUrl = (
    isHqScope
      ? process.env.HQ_CLOVA_SPEECH_INVOKE_URL ||
        process.env.CLOVA_SPEECH_INVOKE_URL ||
        ""
      : process.env.CLOVA_SPEECH_INVOKE_URL || ""
  )
    .trim()
    .replace(/\/+$/, "");

  const secretKey = (
    isHqScope
      ? process.env.HQ_CLOVA_SPEECH_SECRET_KEY ||
        process.env.CLOVA_SPEECH_SECRET_KEY ||
        ""
      : process.env.CLOVA_SPEECH_SECRET_KEY || ""
  ).trim();

  return { invokeUrl: rawInvokeUrl, secretKey };
}

export async function POST(req: NextRequest) {
  try {
    const caller = await authenticateStaffRequest(req);
    if (!caller) {
      return NextResponse.json(
        {
          success: false,
          error: "인증 세션이 만료되었습니다. 다시 로그인해 주세요.",
        },
        { status: 401 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const action = String(body?.action || "").toUpperCase();
    const supabaseAdmin = getAsyncQueueSupabaseAdmin();

    // 1) 대용량 장시간 녹음 파일 직행 업로드용 일회성 Signed Upload URL 발급 (4.5MB 서버리스 제한 우회)
    if (action === "CREATE_UPLOAD_URL") {
      const ext =
        String(body?.ext || "webm")
          .replace(/[^a-z0-9]/gi, "")
          .toLowerCase()
          .slice(0, 8) || "webm";
      const rand = Math.random().toString(36).slice(2, 8);
      const storagePath = `async_jobs/temp_stt_audio/${caller.userId}_${Date.now()}_${rand}.${ext}`;

      const preferredBucket = await ensureMeetingAudioBucket(supabaseAdmin);
      let activeBucket = preferredBucket;
      let signedRes = await supabaseAdmin.storage
        .from(activeBucket)
        .createSignedUploadUrl(storagePath);

      if ((signedRes.error || !signedRes.data?.token) && activeBucket !== ASYNC_ARTIFACTS_BUCKET) {
        activeBucket = ASYNC_ARTIFACTS_BUCKET;
        signedRes = await supabaseAdmin.storage
          .from(activeBucket)
          .createSignedUploadUrl(storagePath);
      }

      if (signedRes.error || !signedRes.data?.token) {
        return NextResponse.json({
          success: true,
          fallbackSync: true,
          reason: signedRes.error?.message || "Signed Upload URL 발급 불가",
        });
      }

      return NextResponse.json({
        success: true,
        bucket: activeBucket,
        storagePath,
        uploadToken: signedRes.data.token,
        signedUrl: signedRes.data.signedUrl,
      });
    }

    // 2) 업로드된 음성에 대해 백그라운드 [Clova 화자분리 STT -> OpenAI 회의록 요약] 통합 작업 시작
    if (action === "START_JOB") {
      const storagePath = String(body?.storagePath || "").trim();
      const rawBucket = String(body?.bucket || "").trim();
      const targetBucket =
        rawBucket === MEETING_AUDIO_TEMP_BUCKET || rawBucket === ASYNC_ARTIFACTS_BUCKET
          ? rawBucket
          : ASYNC_ARTIFACTS_BUCKET;
      const attendees = String(body?.attendees || "").trim();
      const scope = String(body?.scope || "").toLowerCase();
      const isHqScope =
        scope === "hq" ||
        (req.headers.get("x-forwarded-host") || req.headers.get("host") || "")
          .toLowerCase()
          .startsWith("hq.");

      const expectedPrefix = `async_jobs/temp_stt_audio/${caller.userId}_`;
      if (!storagePath.startsWith(expectedPrefix) || storagePath.includes("..")) {
        return NextResponse.json(
          { success: false, error: "유효하지 않은 음성 파일 경로입니다." },
          { status: 403 }
        );
      }

      const pathExtMatch = storagePath.match(/\.([a-z0-9]{2,6})$/i);
      const fileExt = (pathExtMatch ? pathExtMatch[1] : String(body?.ext || "webm"))
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "") || "webm";
      const clovaFileName = `meeting_record.${fileExt}`;

      const { invokeUrl, secretKey } = resolveClovaCredentials(isHqScope);
      if (!invokeUrl || !secretKey) {
        await supabaseAdmin.storage
          .from(targetBucket)
          .remove([storagePath])
          .catch(() => {});
        return NextResponse.json(
          {
            success: false,
            error: "클로바 스피치 API 환경변수가 설정되지 않았습니다.",
          },
          { status: 500 }
        );
      }

      const openAiKey = isHqScope
        ? process.env.HQ_OPENAI_API_KEY || process.env.OPENAI_API_KEY
        : process.env.OPENAI_API_KEY;
      if (!openAiKey) {
        await supabaseAdmin.storage
          .from(targetBucket)
          .remove([storagePath])
          .catch(() => {});
        return NextResponse.json(
          {
            success: false,
            error: "서버에 OPENAI_API_KEY 환경변수가 설정되지 않았습니다.",
          },
          { status: 500 }
        );
      }

      const outcome = await enqueueAndScheduleAsyncJob({
        jobType: "MEETING_STT_MINUTES",
        createdBy: caller.userId,
        initialStageLabel: "회의 녹음 파일 로드 및 화자 분리(STT) 준비 중...",
        ttlHours: 4,
        inputMeta: { scope: isHqScope ? "hq" : "academy", bucket: targetBucket },
        worker: async (helpers) => {
          try {
            await helpers.updateProgress(
              22,
              "클로바 음성 인식(화자 분리) 변환 중..."
            );

            let { data: audioBlob, error: dlErr } =
              await helpers.supabaseAdmin.storage
                .from(targetBucket)
                .download(storagePath);

            if ((dlErr || !audioBlob) && storagePath) {
              await new Promise((r) => setTimeout(r, 650));
              const retryDl = await helpers.supabaseAdmin.storage
                .from(targetBucket)
                .download(storagePath);
              audioBlob = retryDl.data;
              dlErr = retryDl.error;
            }

            if (dlErr || !audioBlob) {
              throw new Error(
                `STORAGE_READ_FAILED: 업로드된 녹음 파일을 읽을 수 없습니다 (${dlErr?.message || "파일 없음"})`
              );
            }

            let segments: Array<{
              speaker: string;
              text: string;
              start: number;
              end: number;
            }> = [];

            // 클로바 스피치는 .webm 컨테이너를 지원하지 않으므로 .webm이 직접 도달했거나 포맷 오류 시 OpenAI Whisper로 자동 폴백
            if (fileExt === "webm") {
              segments = await transcribeWithOpenAiWhisperFallback({
                audioBlob,
                fileName: clovaFileName,
                openAiKey,
              });
            } else {
              const clovaParams = JSON.stringify({
                language: "ko-KR",
                completion: "sync",
                diarization: { enable: true },
              });
              const clovaForm = new FormData();
              clovaForm.append("media", audioBlob, clovaFileName);
              clovaForm.append("params", clovaParams);

              const clovaRes = await fetch(`${invokeUrl}/recognizer/upload`, {
                method: "POST",
                headers: {
                  "X-CLOVASPEECH-API-KEY": secretKey,
                },
                body: clovaForm,
              });
              const clovaRaw = await clovaRes.text();
              let clovaJson: any = null;
              try {
                clovaJson = JSON.parse(clovaRaw);
              } catch {
                throw new Error(
                  `클로바 음성 인식 서버 응답 오류 (HTTP ${clovaRes.status})`
                );
              }

              if (clovaJson?.result !== "COMPLETED") {
                const clovaErrMsg =
                  clovaJson?.message ||
                  "음성 인식(STT) 처리 중 오류가 발생했습니다.";
                if (isClovaUnsupportedFormatError(clovaErrMsg)) {
                  console.warn(
                    `[Meeting Audio] Clova rejected format (${clovaFileName}: ${clovaErrMsg}) -> falling back to OpenAI Whisper`
                  );
                  segments = await transcribeWithOpenAiWhisperFallback({
                    audioBlob,
                    fileName: clovaFileName,
                    openAiKey,
                  });
                } else {
                  throw new Error(clovaErrMsg);
                }
              } else {
                const rawSegments: ClovaSegmentRaw[] = Array.isArray(
                  clovaJson.segments
                )
                  ? clovaJson.segments
                  : [];
                segments = rawSegments.map((seg) => ({
                  speaker: seg.speaker?.name || "화자",
                  text: seg.text || "",
                  start: seg.start ?? 0,
                  end: seg.end ?? 0,
                }));
              }
            }

            const textForAi = segments
              .map((t) => `${t.speaker}: ${t.text}`)
              .join("\n")
              .trim();

            if (!textForAi) {
              return {
                resultData: {
                  emptyAudio: true,
                  segments: [],
                  aiResult: null,
                },
                finalStageLabel: "음성이 감지되지 않았습니다.",
              };
            }

            await helpers.updateProgress(
              70,
              "AI 회의록 핵심 요약 및 업무 추출 중...",
              { emptyAudio: false, segments, aiResult: null }
            );

            const openai = new OpenAI({ apiKey: openAiKey });
            const basePrompt = isHqScope
              ? HQ_MINUTES_SYSTEM_PROMPT
              : ACADEMY_MINUTES_SYSTEM_PROMPT;
            const dynamicPrompt = `이 회의의 실제 참석자는 [ ${
              attendees || "미정"
            } ] 입니다. 대화의 문맥과 화자들의 호칭을 파악하여, 화자 1/화자 2 또는 화자 A/화자 B 등의 식별자를 참석자들의 실제 이름으로 자연스럽게 매핑해서 요약해 주세요.\n\n${basePrompt}`;

            const completion = await openai.chat.completions.create({
              model: "gpt-4o-mini",
              messages: [
                { role: "system", content: dynamicPrompt },
                { role: "user", content: textForAi },
              ],
              response_format: { type: "json_object" },
              temperature: 0.2,
            });

            const rawContent = completion.choices[0]?.message?.content || "{}";
            const aiResult = JSON.parse(rawContent);

            return {
              resultData: {
                emptyAudio: false,
                segments,
                aiResult,
              },
              finalStageLabel: "회의록 분석이 완료되었습니다!",
            };
          } finally {
            await helpers.supabaseAdmin.storage
              .from(targetBucket)
              .remove([storagePath])
              .catch(() => {});
          }
        },
      });

      // DB에 async_job_queue 테이블이 아직 없더라도 이미 업로드된 음성 파일은 유지하여
      // /api/clova-speech 가 스토리지 경로(JSON 150B)로 직접 읽어 전사할 수 있게 함!
      if (!outcome.available) {
        return NextResponse.json({
          success: true,
          fallbackSync: true,
          keepStorageObject: true,
          bucket: targetBucket,
          storagePath,
        });
      }

      return NextResponse.json(
        {
          success: true,
          jobId: outcome.job.job_id,
          status: outcome.job.status,
          stageLabel: outcome.job.stage_label,
        },
        { status: 202 }
      );
    }

    return NextResponse.json(
      { success: false, error: "지원하지 않는 요청입니다." },
      { status: 400 }
    );
  } catch (err: any) {
    console.error("[Meeting Audio Async Route Error]:", err);
    return NextResponse.json(
      { success: false, error: err?.message || "회의 음성 작업 등록 실패" },
      { status: 500 }
    );
  }
}
