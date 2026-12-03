// src/app/api/exam-pdf/route.ts

import crypto from "crypto";
import fs from "fs";
import os from "os";
import { NextRequest, NextResponse } from "next/server";
import puppeteer, { type Browser } from "puppeteer-core";
// @ts-ignore: 해당 패키지는 공식 타입 선언이 없으므로 TS 에러 무시
import chromium from "@sparticuz/chromium-min";
import { PDFDocument } from "pdf-lib";
import {
  authenticateStaffRequest,
  enqueueAndScheduleAsyncJob,
  extractRawAccessToken,
  getAsyncQueueSupabaseAdmin,
} from "@/lib/asyncJobQueueServer";
import { STAFF_SESSION_COOKIE } from "@/lib/staffSessionServer";

export const runtime = "nodejs";
export const maxDuration = 300;

const isServerless = !!(
  process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME
);

function findExistingChrome(): string | null {
  if (isServerless) return null;
  const envChrome = process.env.CHROME_EXECUTABLE_PATH;
  if (envChrome && fs.existsSync(/*turbopackIgnore: true*/ envChrome)) {
    return envChrome;
  }
  const home = os.homedir();
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    `${home}\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe`,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    `${home}\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe`,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  for (const p of candidates) {
    if (fs.existsSync(/*turbopackIgnore: true*/ p)) return p;
  }
  return null;
}

const existingChromePath = isServerless ? null : findExistingChrome();

// ============================================================================
// 1. Puppeteer 웜 브라우저 풀 + 동시 렌더링 세마포어 (메모리 폭주 / OOM 원천 방지)
// ============================================================================
const MAX_CONCURRENT_RENDERS = 2;
const BROWSER_IDLE_CLOSE_MS = 90_000;

let sharedBrowser: Browser | null = null;
let launchingBrowserPromise: Promise<Browser> | null = null;
let activeRenderCount = 0;
let idleCloseTimer: ReturnType<typeof setTimeout> | null = null;
const renderWaitQueue: Array<() => void> = [];

async function acquireRenderSlot(): Promise<void> {
  if (idleCloseTimer) {
    clearTimeout(idleCloseTimer);
    idleCloseTimer = null;
  }
  if (activeRenderCount < MAX_CONCURRENT_RENDERS) {
    activeRenderCount += 1;
    return;
  }
  await new Promise<void>((resolve) => {
    renderWaitQueue.push(resolve);
  });
  activeRenderCount += 1;
}

function releaseRenderSlot(): void {
  activeRenderCount = Math.max(0, activeRenderCount - 1);
  const next = renderWaitQueue.shift();
  if (next) {
    next();
    return;
  }
  if (activeRenderCount === 0 && sharedBrowser) {
    if (idleCloseTimer) clearTimeout(idleCloseTimer);
    idleCloseTimer = setTimeout(() => {
      idleCloseTimer = null;
      if (activeRenderCount === 0 && sharedBrowser) {
        const toClose = sharedBrowser;
        sharedBrowser = null;
        void toClose.close().catch(() => {});
      }
    }, BROWSER_IDLE_CLOSE_MS);
  }
}

async function getWarmBrowser(): Promise<Browser> {
  if (sharedBrowser && sharedBrowser.connected) {
    return sharedBrowser;
  }
  sharedBrowser = null;

  if (launchingBrowserPromise) {
    return launchingBrowserPromise;
  }

  launchingBrowserPromise = (async () => {
    const browser = await puppeteer.launch(
      isServerless
        ? {
            args: chromium.args,
            executablePath: await chromium.executablePath(
              "https://github.com/Sparticuz/chromium/releases/download/v131.0.1/chromium-v131.0.1-pack.tar"
            ),
            headless: true,
          }
        : {
            headless: true,
            executablePath: existingChromePath || undefined,
          }
    );
    browser.on("disconnected", () => {
      if (sharedBrowser === browser) {
        sharedBrowser = null;
      }
    });
    sharedBrowser = browser;
    return browser;
  })().finally(() => {
    launchingBrowserPromise = null;
  });

  return launchingBrowserPromise;
}

interface PdfRenderCookies {
  authToken: string | null;
  staffSessionCookie: string | null;
}

async function generateTrimmedPdf(
  origin: string,
  examId: string,
  extraParams: Record<string, string>,
  cookies: PdfRenderCookies,
  onStage?: (progress: number, label: string) => Promise<void>
): Promise<Uint8Array> {
  await onStage?.(18, "PDF 렌더링 슬롯 확보 중...");
  await acquireRenderSlot();

  try {
    await onStage?.(30, "전용 조판 엔진 준비 중...");
    const browser = await getWarmBrowser();
    const context = await browser.createBrowserContext();

    try {
      const page = await context.newPage();
      await page.setViewport({
        width: 1400,
        height: 2000,
        deviceScaleFactor: 1,
      });

      const cookiesToSet: Array<{ name: string; value: string; url: string }> =
        [];
      if (cookies.authToken) {
        cookiesToSet.push({
          name: "sb-access-token",
          value: cookies.authToken,
          url: origin,
        });
      }
      if (cookies.staffSessionCookie) {
        cookiesToSet.push({
          name: STAFF_SESSION_COOKIE,
          value: cookies.staffSessionCookie,
          url: origin,
        });
      }
      if (cookiesToSet.length > 0) {
        await page.setCookie(...cookiesToSet);
      }

      const pageErrors: string[] = [];
      page.on("pageerror", (err: any) => pageErrors.push(err.message));
      page.on("console", (msg: any) => {
        if (msg.type() === "error") {
          pageErrors.push(`[console.error] ${msg.text()}`);
        }
      });

      await onStage?.(48, "시험지 문항 및 수식(MathJax) 조판 중...");
      const query = new URLSearchParams({ exam_id: examId, ...extraParams });
      const url = `${origin}/exam/viewer?${query.toString()}`;
      await page.goto(url, { waitUntil: "load", timeout: 35000 });

      let renderReady = false;
      for (let i = 0; i < 110; i++) {
        renderReady = await page.evaluate(
          () => (window as any).__examRenderReady === true
        );
        if (renderReady) break;
        await new Promise((r) => setTimeout(r, 300));
      }

      if (renderReady) {
        await new Promise((r) => setTimeout(r, 500));
        let stillReady = await page.evaluate(
          () => (window as any).__examRenderReady === true
        );
        if (!stillReady) {
          for (let i = 0; i < 100 && !stillReady; i++) {
            await new Promise((r) => setTimeout(r, 300));
            stillReady = await page.evaluate(
              () => (window as any).__examRenderReady === true
            );
          }
          renderReady = stillReady;
        }
      }

      if (!renderReady) {
        let containerText = "";
        try {
          containerText = await page.evaluate(
            () =>
              document.getElementById("exam-container")?.innerText?.trim() || ""
          );
        } catch {
          // ignore
        }

        const detailParts: string[] = [];
        if (containerText) {
          detailParts.push(`화면에 표시된 내용: "${containerText}"`);
        }
        if (pageErrors.length > 0) {
          detailParts.push(
            `브라우저 에러 로그:\n- ${pageErrors.join("\n- ")}`
          );
        }
        const detail =
          detailParts.length > 0
            ? `\n${detailParts.join("\n")}`
            : " (화면에 아무 에러도 안 뜨고 멈춰있음 - exam_id 확인 필요)";

        throw new Error(`문제지 렌더링이 시간 내에 끝나지 않음${detail}`);
      }

      const intendedPages = await page.evaluate(
        () => document.querySelectorAll(".a3-page").length
      );
      if (intendedPages === 0) {
        throw new Error(
          "문제지 렌더링 실패 (.a3-page 없음) - exam_id 확인 필요"
        );
      }

      await onStage?.(78, "고해상도 인쇄용 PDF 변환 및 여백 재단 중...");
      await page.emulateMediaType("print");
      const pdfBuffer = await page.pdf({
        printBackground: true,
        preferCSSPageSize: true,
      });

      const pdfDoc = await PDFDocument.load(pdfBuffer);
      const actualPages = pdfDoc.getPageCount();
      if (actualPages > intendedPages) {
        for (let i = 0; i < actualPages - intendedPages; i++) {
          pdfDoc.removePage(pdfDoc.getPageCount() - 1);
        }
      }
      return await pdfDoc.save();
    } finally {
      await context.close().catch(() => {});
    }
  } finally {
    releaseRenderSlot();
  }
}

function extractExtraParamsFromSearch(
  sp: URLSearchParams
): Record<string, string> {
  const extraParams: Record<string, string> = {};
  [
    "column",
    "split",
    "numberColor",
    "titleColor",
    "lineColor",
    "titleMode",
  ].forEach((key) => {
    const v = sp.get(key);
    if (v) extraParams[key] = v;
  });
  return extraParams;
}

function sanitizeFilename(raw: string): string {
  const cleaned = String(raw || "시험지")
    .replace(/[\\/:*?"<>|\r\n]+/g, "_")
    .trim();
  return `${cleaned || "시험지"}.pdf`;
}

async function computeExamPdfDedupeKey(
  examId: string,
  extraParams: Record<string, string>
): Promise<{ dedupeKey: string; suggestedTitle: string }> {
  const supabaseAdmin = getAsyncQueueSupabaseAdmin();
  const [masterRes, itemsRes] = await Promise.all([
    supabaseAdmin
      .from("exam_master")
      .select("exam_id, title, sub_title, exam_type")
      .eq("exam_id", examId)
      .maybeSingle(),
    supabaseAdmin
      .from("exam_item")
      .select("question_id, sort_order, assigned_score")
      .eq("exam_id", examId)
      .order("sort_order", { ascending: true }),
  ]);

  const fingerprintObj = {
    examId: String(examId),
    master: masterRes.data || null,
    items: itemsRes.data || [],
    extraParams,
  };
  const hash = crypto
    .createHash("sha256")
    .update(JSON.stringify(fingerprintObj))
    .digest("hex")
    .slice(0, 28);

  return {
    dedupeKey: `exam_pdf:${examId}:${hash}`,
    suggestedTitle: String(masterRes.data?.title || `exam_${examId}`),
  };
}

/**
 * [신규 권장] POST /api/exam-pdf — 비동기 작업 큐 + 캐시 히트 즉시 응답 모드
 * - 동일 시험지 구성으로 생성된 PDF가 있으면 0.1초 만에 Signed URL을 반환하고,
 *   없으면 HTTP 202로 즉시 응답한 뒤 백그라운드에서 PDF를 생성하여 타임아웃을 원천 차단합니다.
 */
export async function POST(req: NextRequest) {
  try {
    const caller = await authenticateStaffRequest(req);
    if (!caller) {
      return NextResponse.json(
        { error: "로그인 세션이 만료되었습니다. 다시 로그인 후 PDF를 생성해주세요." },
        { status: 401 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const examId = String(
      body?.exam_id || req.nextUrl.searchParams.get("exam_id") || ""
    ).trim();
    if (!examId) {
      return NextResponse.json(
        { error: "exam_id 파라미터가 필요합니다." },
        { status: 400 }
      );
    }

    const extraParams: Record<string, string> = {
      ...extractExtraParamsFromSearch(req.nextUrl.searchParams),
    };
    if (body?.extraParams && typeof body.extraParams === "object") {
      for (const k of [
        "column",
        "split",
        "numberColor",
        "titleColor",
        "lineColor",
        "titleMode",
      ]) {
        if (body.extraParams[k]) {
          extraParams[k] = String(body.extraParams[k]);
        }
      }
    }

    let safeOrigin = req.nextUrl.origin;
    if (safeOrigin.includes("0.0.0.0")) {
      safeOrigin = safeOrigin.replace("0.0.0.0", "127.0.0.1");
    }

    const renderCookies: PdfRenderCookies = {
      authToken: caller.rawAccessToken || extractRawAccessToken(req),
      staffSessionCookie: req.cookies.get(STAFF_SESSION_COOKIE)?.value || null,
    };

    const { dedupeKey, suggestedTitle } = await computeExamPdfDedupeKey(
      examId,
      extraParams
    );
    const desiredFilename = sanitizeFilename(body?.filename || suggestedTitle);

    const outcome = await enqueueAndScheduleAsyncJob({
      jobType: "EXAM_PDF",
      createdBy: caller.userId,
      initialStageLabel: "시험지 PDF 조판 작업 대기 중...",
      dedupeKey,
      reuseSucceededWithinSec: 60 * 60 * 4, // 문항 변경 없을 시 4시간 동안 즉시 캐시 재사용
      ttlHours: 6,
      inputMeta: { exam_id: examId, extraParams },
      worker: async (helpers) => {
        const pdfBytes = await generateTrimmedPdf(
          safeOrigin,
          examId,
          extraParams,
          renderCookies,
          async (p, label) => {
            await helpers.updateProgress(p, label);
          }
        );

        await helpers.updateProgress(92, "완성된 PDF 파일 저장 중...");
        const storagePath = `async_jobs/exam_pdf/${examId}_${helpers.jobId}.pdf`;
        await helpers.uploadArtifact({
          bytes: pdfBytes,
          contentType: "application/pdf",
          storagePath,
          downloadFilename: desiredFilename,
        });

        return {
          resultData: {
            exam_id: examId,
            byteLength: pdfBytes.length,
          },
          artifactStoragePath: storagePath,
          artifactFilename: desiredFilename,
          finalStageLabel: "PDF 생성 완료!",
        };
      },
    });

    if (!outcome.available) {
      // DB에 async_job_queue 미적용 시 클라이언트가 즉시 기존 GET 동기식으로 폴백하도록 안내
      return NextResponse.json({
        success: true,
        fallbackSync: true,
      });
    }

    if (outcome.reusedCompleted) {
      return NextResponse.json({
        success: true,
        status: "SUCCEEDED",
        cached: true,
        jobId: outcome.job.job_id,
        downloadUrl: outcome.downloadUrl,
        filename: desiredFilename,
      });
    }

    return NextResponse.json(
      {
        success: true,
        status: outcome.job.status,
        jobId: outcome.job.job_id,
        stageLabel: outcome.job.stage_label,
      },
      { status: 202 }
    );
  } catch (e: any) {
    console.error("[Exam PDF Async POST 실패]:", e?.message || e);
    return NextResponse.json(
      { error: e?.message || "PDF 작업 등록 중 오류가 발생했습니다." },
      { status: 500 }
    );
  }
}

/**
 * [하위 호환 유지] GET /api/exam-pdf — 직접 링크 및 큐 미설치 환경 동기식 폴백용
 */
export async function GET(req: NextRequest) {
  const examId = req.nextUrl.searchParams.get("exam_id");
  if (!examId) {
    return NextResponse.json(
      { error: "exam_id 파라미터가 필요합니다." },
      { status: 400 }
    );
  }

  const extraParams = extractExtraParamsFromSearch(req.nextUrl.searchParams);

  let safeOrigin = req.nextUrl.origin;
  if (safeOrigin.includes("0.0.0.0")) {
    safeOrigin = safeOrigin.replace("0.0.0.0", "127.0.0.1");
  }

  const caller = await authenticateStaffRequest(req);
  if (!caller) {
    return NextResponse.json(
      { error: "로그인 세션이 만료되었습니다. 다시 로그인 후 PDF를 생성해주세요." },
      { status: 401 }
    );
  }

  try {
    const pdfBytes = await generateTrimmedPdf(safeOrigin, examId, extraParams, {
      authToken: caller.rawAccessToken || extractRawAccessToken(req),
      staffSessionCookie: req.cookies.get(STAFF_SESSION_COOKIE)?.value || null,
    });

    return new NextResponse(Buffer.from(pdfBytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="exam_${examId}.pdf"`,
      },
    });
  } catch (e: any) {
    console.error(`[PDF 생성 실패] exam_id=${examId}:`, e.message);
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
