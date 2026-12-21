"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { type PreviewProblem, authHeaders } from "../_lib/typesAndThemes";

let pdfJs3LoadPromise: Promise<any> | null = null;

export function ensurePdfJs3Loaded(): Promise<any> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("브라우저 환경에서만 PDF 렌더링이 가능합니다."));
  }
  if ((window as any).pdfjsLib) {
    return Promise.resolve((window as any).pdfjsLib);
  }
  if (pdfJs3LoadPromise) return pdfJs3LoadPromise;

  pdfJs3LoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js";
    script.async = true;
    script.onload = () => {
      const lib = (window as any).pdfjsLib;
      if (!lib) {
        pdfJs3LoadPromise = null;
        reject(new Error("PDF.js 라이브러리를 초기화하지 못했습니다."));
        return;
      }
      lib.GlobalWorkerOptions.workerSrc =
        "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
      resolve(lib);
    };
    script.onerror = () => {
      pdfJs3LoadPromise = null;
      reject(new Error("PDF.js 스크립트 로드에 실패했습니다."));
    };
    document.head.appendChild(script);
  });
  return pdfJs3LoadPromise;
}


export interface PdfPtRect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface PdfTextSpanBox extends PdfPtRect {
  str: string;
}

export type CropDragHandle = "move" | "draw" | "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

export function PdfRetargetCropPanel({
  slot,
  problem,
  pageNumForCrop,
  sourceMeta,
  initialBox,
  recoverableText,
  onApplyCrop,
  onInsertStemFigure,
  onClose,
}: {
  slot: "img1" | "img2";
  problem: PreviewProblem;
  pageNumForCrop: number;
  sourceMeta: Record<string, any> | null;
  initialBox: Record<string, any> | null;
  recoverableText: string;
  onApplyCrop: (
    slot: "img1" | "img2",
    publicUrl: string,
    nextBox: Record<string, any>,
    separatedTextForQ2?: string
  ) => void;
  onInsertStemFigure?: (tagType: "도형" | "오른쪽도형", publicUrl: string) => void;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [applying, setApplying] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [pageSize, setPageSize] = useState<{ w: number; h: number }>({ w: 637.8, h: 850.39 });
  const [activePdfPage, setActivePdfPage] = useState<number>(
    () => Number(initialBox?.page) || pageNumForCrop || problem.page_number || 1
  );
  const [pageLabel, setPageLabel] = useState<string>(
    () => String(Number(initialBox?.page) || pageNumForCrop || problem.page_number || 1)
  );
  const [figureBoxes, setFigureBoxes] = useState<Array<PdfPtRect & { type?: string }>>([]);
  const [blankRects, setBlankRects] = useState<PdfPtRect[]>([]);
  const [textSpans, setTextSpans] = useState<PdfTextSpanBox[]>([]);
  const [cropBox, setCropBox] = useState<PdfPtRect>({ x1: 80, y1: 140, x2: 320, y2: 280 });
  const [originBox, setOriginBox] = useState<PdfPtRect>({ x1: 80, y1: 140, x2: 320, y2: 280 });
  const [previewDataUrl, setPreviewDataUrl] = useState<string>("");
  const [attachStrippedToQ2, setAttachStrippedToQ2] = useState<boolean>(false);

  const hiDpiCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    handle: CropDragHandle;
    startPtX: number;
    startPtY: number;
    startBox: PdfPtRect;
  } | null>(null);

  const DPI = 300;
  const PT_TO_PX = DPI / 72;

  const clampRect = useCallback(
    (r: PdfPtRect, pw = pageSize.w, ph = pageSize.h): PdfPtRect => {
      const minX = Math.max(0, Math.min(pw - 8, Math.min(r.x1, r.x2)));
      const maxX = Math.min(pw, Math.max(minX + 8, Math.max(r.x1, r.x2)));
      const minY = Math.max(0, Math.min(ph - 8, Math.min(r.y1, r.y2)));
      const maxY = Math.min(ph, Math.max(minY + 8, Math.max(r.y1, r.y2)));
      return {
        x1: Math.round(minX * 100) / 100,
        y1: Math.round(minY * 100) / 100,
        x2: Math.round(maxX * 100) / 100,
        y2: Math.round(maxY * 100) / 100,
      };
    },
    [pageSize.w, pageSize.h]
  );

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setErrMsg(null);
      try {
        const qs = new URLSearchParams({
          mode: "pdf_crop_context",
          page_number: String(activePdfPage || pageNumForCrop || problem.page_number),
          question_id: problem.question_id || "",
        });
        if (sourceMeta?.book_id) qs.set("book_id", String(sourceMeta.book_id));
        if (sourceMeta?.batch_id) qs.set("batch_id", String(sourceMeta.batch_id));
        if (problem.staging_id) qs.set("staging_id", String(problem.staging_id));

        const [ctxRes, pdfjsLib] = await Promise.all([
          fetch(`/api/board-preview?${qs.toString()}`, { headers: await authHeaders() }),
          ensurePdfJs3Loaded(),
        ]);
        const ctxJson = await ctxRes.json();
        if (!ctxRes.ok || !ctxJson?.success || !ctxJson?.pdf_base64) {
          throw new Error(ctxJson?.error || "원본 PDF 페이지를 불러올 수 없습니다.");
        }
        if (cancelled) return;

        const binStr = atob(ctxJson.pdf_base64);
        const pdfData = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) pdfData[i] = binStr.charCodeAt(i);

        const pdfDoc = await pdfjsLib.getDocument({
          data: pdfData,
          cMapUrl: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/cmaps/",
          cMapPacked: true,
          standardFontDataUrl: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/standard_fonts/",
        }).promise;
        const page = await pdfDoc.getPage(1);
        if (cancelled) return;

        const vp1 = page.getViewport({ scale: 1.0 });
        const pw = Number(ctxJson.page_width) || vp1.width || 637.8;
        const ph = Number(ctxJson.page_height) || vp1.height || 850.39;

        const hiVp = page.getViewport({ scale: PT_TO_PX });
        const offCanvas = document.createElement("canvas");
        offCanvas.width = Math.round(hiVp.width);
        offCanvas.height = Math.round(hiVp.height);
        const offCtx = offCanvas.getContext("2d");
        if (!offCtx) throw new Error("캔버스 컨텍스트를 생성할 수 없습니다.");
        offCtx.fillStyle = "#ffffff";
        offCtx.fillRect(0, 0, offCanvas.width, offCanvas.height);
        await page.render({ canvasContext: offCtx, viewport: hiVp }).promise;
        if (cancelled) return;

        const spans: PdfTextSpanBox[] = [];
        try {
          const tc = await page.getTextContent();
          for (const item of tc?.items || []) {
            const txt = String(item?.str ?? "");
            if (!txt.trim()) continue;
            const tr = pdfjsLib.Util.transform(vp1.transform, item.transform);
            const fontH = Math.hypot(tr[2], tr[3]) || Math.abs(Number(item.height)) || 11;
            const sx1 = Number(tr[4]);
            const syBase = Number(tr[5]);
            const sw = Math.max(2, Number(item.width) || txt.length * fontH * 0.55);
            spans.push({
              x1: sx1,
              y1: syBase - fontH * 0.88,
              x2: sx1 + sw,
              y2: syBase + fontH * 0.22,
              str: txt,
            });
          }
        } catch {
          /* 텍스트 레이어가 없어도 드래그 및 coords.json 기반 타겟팅 동작 */
        }

        hiDpiCanvasRef.current = offCanvas;
        setPageSize({ w: pw, h: ph });
        setPageLabel(String(ctxJson.page_name || pageNumForCrop));
        const figs: Array<PdfPtRect & { type?: string }> = Array.isArray(ctxJson.figure_boxes)
          ? ctxJson.figure_boxes
          : [];
        const rects: PdfPtRect[] = Array.isArray(ctxJson.blank_rects) ? ctxJson.blank_rects : [];
        setFigureBoxes(figs);
        setBlankRects(rects);
        setTextSpans(spans);

        const isSameAsInitialBoxPage =
          !initialBox?.page || Number(initialBox.page) === Number(activePdfPage);
        let initRect: PdfPtRect;
        if (
          isSameAsInitialBoxPage &&
          initialBox &&
          Number.isFinite(Number(initialBox.x1)) &&
          Number.isFinite(Number(initialBox.y1)) &&
          Number.isFinite(Number(initialBox.x2)) &&
          Number.isFinite(Number(initialBox.y2)) &&
          Number(initialBox.x2) > Number(initialBox.x1) + 4 &&
          Number(initialBox.y2) > Number(initialBox.y1) + 4
        ) {
          initRect = {
            x1: Number(initialBox.x1),
            y1: Number(initialBox.y1),
            x2: Number(initialBox.x2),
            y2: Number(initialBox.y2),
          };
        } else if (figs.length > 0) {
          const f0 = figs[0];
          initRect = { x1: f0.x1 - 4, y1: f0.y1 - 4, x2: f0.x2 + 4, y2: f0.y2 + 4 };
        } else {
          initRect = { x1: 75, y1: 140, x2: Math.min(pw - 60, 480), y2: 310 };
        }
        const safeInit = {
          x1: Math.max(0, Math.min(pw - 10, initRect.x1)),
          y1: Math.max(0, Math.min(ph - 10, initRect.y1)),
          x2: Math.min(pw, Math.max(initRect.x1 + 10, initRect.x2)),
          y2: Math.min(ph, Math.max(initRect.y1 + 10, initRect.y2)),
        };
        setOriginBox(safeInit);
        setCropBox(safeInit);
        setLoading(false);

        requestAnimationFrame(() => {
          const disp = displayCanvasRef.current;
          if (disp && hiDpiCanvasRef.current) {
            disp.width = hiDpiCanvasRef.current.width;
            disp.height = hiDpiCanvasRef.current.height;
            const dCtx = disp.getContext("2d");
            if (dCtx) dCtx.drawImage(hiDpiCanvasRef.current, 0, 0);
          }
          const wrap = scrollWrapRef.current;
          if (wrap && disp) {
            const centerRatio = ((safeInit.y1 + safeInit.y2) * 0.5) / ph;
            const targetScroll = centerRatio * wrap.scrollHeight - wrap.clientHeight * 0.45;
            wrap.scrollTop = Math.max(0, targetScroll);
          }
        });
      } catch (e: any) {
        if (!cancelled) {
          setErrMsg(e?.message || "원본 PDF 로드 실패");
          setLoading(false);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [
    activePdfPage,
    pageNumForCrop,
    problem.page_number,
    problem.question_id,
    problem.staging_id,
    sourceMeta,
    initialBox,
    PT_TO_PX,
  ]);

  // 선택 영역 변경 시 실시간 300dpi 크롭 미리보기 갱신
  useEffect(() => {
    const srcCanvas = hiDpiCanvasRef.current;
    if (!srcCanvas || loading) return;
    const sx = Math.max(0, Math.round(cropBox.x1 * PT_TO_PX));
    const sy = Math.max(0, Math.round(cropBox.y1 * PT_TO_PX));
    const sw = Math.max(12, Math.min(srcCanvas.width - sx, Math.round((cropBox.x2 - cropBox.x1) * PT_TO_PX)));
    const sh = Math.max(12, Math.min(srcCanvas.height - sy, Math.round((cropBox.y2 - cropBox.y1) * PT_TO_PX)));
    const pv = document.createElement("canvas");
    pv.width = sw;
    pv.height = sh;
    const pCtx = pv.getContext("2d");
    if (!pCtx) return;
    pCtx.fillStyle = "#ffffff";
    pCtx.fillRect(0, 0, sw, sh);
    pCtx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
    setPreviewDataUrl(pv.toDataURL("image/png"));
  }, [cropBox, loading, PT_TO_PX]);

  // 인디자인 PDF에서 (1)~(9)의 숫자가 외곽선 벡터로 분리되어 '(' 와 ')' 만 텍스트 레이어에 남는 경우까지 모두 감지
  const findNearestParenSubMarker = (base: PdfPtRect): PdfPtRect | null => {
    const boxW = base.x2 - base.x1;
    const midX = (base.x1 + base.x2) * 0.5;
    const colMinX = boxW > 280 ? 42 : midX < pageSize.w * 0.5 ? 42 : pageSize.w * 0.49;
    const colMaxX = boxW > 280 ? pageSize.w - 38 : midX < pageSize.w * 0.5 ? pageSize.w * 0.515 : pageSize.w - 38;

    const candidates: PdfPtRect[] = [];
    for (const sp of textSpans) {
      const t = sp.str.trim();
      if (/^\(\s*\d{1,2}\s*\)$/.test(t)) {
        candidates.push({ x1: sp.x1, y1: sp.y1, x2: sp.x2, y2: sp.y2 });
      }
    }
    const opens = textSpans.filter((s) => s.str.includes("("));
    const closes = textSpans.filter((s) => s.str.includes(")"));
    for (const ob of opens) {
      for (const cb of closes) {
        if (Math.abs(cb.y1 - ob.y1) <= 3.0 && cb.x1 - ob.x1 >= 4.0 && cb.x2 - ob.x1 <= 30.0) {
          candidates.push({
            x1: ob.x1,
            y1: Math.min(ob.y1, cb.y1),
            x2: cb.x2,
            y2: Math.max(ob.y2, cb.y2),
          });
        }
      }
    }

    const valid = candidates.filter(
      (mk) =>
        mk.x1 >= colMinX &&
        mk.x2 <= Math.min(colMaxX, base.x1 + 45) &&
        mk.x1 >= base.x1 - 88 &&
        mk.y1 >= base.y1 - 72 &&
        mk.y2 <= base.y2 + 12
    );
    if (valid.length === 0) return null;
    valid.sort(
      (a, b) =>
        Math.abs(a.x1 - base.x1) +
        Math.abs(a.y1 - base.y1) -
        (Math.abs(b.x1 - base.x1) + Math.abs(b.y1 - base.y1))
    );
    return valid[0];
  };

  // 0) 원클릭: 우측·하단은 그대로 두고 좌상단 서브번호 '(1)'~'(6)' 만 잘림 없이 포함하도록 타겟팅
  const handleAutoIncludeSubMarkerOnly = () => {
    const mk = findNearestParenSubMarker(cropBox);
    if (!mk) {
      setCropBox((b) => clampRect({ ...b, x1: b.x1 - 18, y1: b.y1 - 12 }));
      return;
    }
    setCropBox((b) =>
      clampRect({
        x1: Math.min(b.x1, mk.x1 - 3.6),
        y1: Math.min(b.y1, mk.y1 - 3.2),
        x2: Math.max(b.x2, mk.x2 + 2.5),
        y2: Math.max(b.y2, mk.y2 + 2.5),
      })
    );
  };

  // 1) 원클릭: 소문항 번호((1)/(2)) + 도형 + 옆/아래 식·빈칸까지 잘림 없이 전체 포함 타겟팅
  const handleAutoTargetFullExpression = () => {
    const base = cropBox;
    const boxW = base.x2 - base.x1;
    const midX = (base.x1 + base.x2) * 0.5;
    const colMinX = boxW > 270 ? 48 : midX < pageSize.w * 0.5 ? 48 : pageSize.w * 0.5;
    const colMaxX = boxW > 270 ? pageSize.w - 42 : midX < pageSize.w * 0.5 ? pageSize.w * 0.515 : pageSize.w - 38;

    let nx1 = base.x1;
    let ny1 = base.y1;
    let nx2 = base.x2;
    let ny2 = base.y2;

    // (a) 좌상단 소문항 번호 '(1)'~'(6)' 포함 (숫자가 외곽선 벡터인 경우도 포함)
    const subMk = findNearestParenSubMarker(base);
    if (subMk) {
      nx1 = Math.min(nx1, subMk.x1);
      ny1 = Math.min(ny1, subMk.y1);
      nx2 = Math.max(nx2, subMk.x2);
      ny2 = Math.max(ny2, subMk.y2);
    }

    // (b) 같은 행(우측 인라인) 또는 바로 아래(<= 20pt) 빈칸 사각형(Rectangle) 포함
    for (const r of blankRects) {
      if (r.x1 < colMinX || r.x2 > colMaxX) continue;
      const sameRow = r.y2 >= ny1 - 4 && r.y1 <= ny2 + 4;
      const rightBelow =
        r.y1 >= ny2 - 4 && r.y1 <= ny2 + 20 && r.x1 >= nx1 - 24 && r.x2 <= Math.max(nx2 + 45, colMaxX);
      if (sameRow || rightBelow) {
        nx1 = Math.min(nx1, r.x1);
        ny1 = Math.min(ny1, r.y1);
        nx2 = Math.max(nx2, r.x2);
        ny2 = Math.max(ny2, r.y2);
      }
    }

    // (c) 확장된 y 밴드와 같은 행에 있는 인라인 텍스트('예각 : ... 개', '㉠=...°' 등) 및 경계에 걸친 글자 전체 포함
    for (let pass = 0; pass < 2; pass++) {
      for (const sp of textSpans) {
        if (sp.x1 < colMinX - 4 || sp.x2 > colMaxX + 4) continue;
        const sameBand =
          sp.y2 >= ny1 + 1 &&
          sp.y1 <= ny2 - 1 &&
          sp.x1 >= nx1 - 12 &&
          sp.x2 <= colMaxX;
        const ix1 = Math.max(nx1, sp.x1);
        const iy1 = Math.max(ny1, sp.y1);
        const ix2 = Math.min(nx2, sp.x2);
        const iy2 = Math.min(ny2, sp.y2);
        const partiallySliced = ix2 > ix1 + 0.3 && iy2 > iy1 + 0.3;
        if (sameBand || partiallySliced) {
          nx1 = Math.min(nx1, sp.x1);
          ny1 = Math.min(ny1, sp.y1);
          nx2 = Math.max(nx2, sp.x2);
          ny2 = Math.max(ny2, sp.y2);
        }
      }
    }

    setAttachStrippedToQ2(false);
    setCropBox(clampRect({ x1: nx1 - 3.8, y1: ny1 - 3.5, x2: nx2 + 4.0, y2: ny2 + 3.5 }));
  };

  // 2) 원클릭: 글자('예', '둔', '(2)' 등) 침범 없이 순수 도형만 타이트하게 타겟팅 (+생략된 식은 하단 발문으로 복원)
  const handleAutoTargetPureFigure = () => {
    const base = cropBox;
    const candidates = figureBoxes.filter((f) => {
      const w = f.x2 - f.x1;
      const h = f.y2 - f.y1;
      if (w < 32 && h < 32) return false;
      const ix1 = Math.max(base.x1, f.x1);
      const iy1 = Math.max(base.y1, f.y1);
      const ix2 = Math.min(base.x2, f.x2);
      const iy2 = Math.min(base.y2, f.y2);
      if (ix2 <= ix1 || iy2 <= iy1) return false;
      const inter = (ix2 - ix1) * (iy2 - iy1);
      const fArea = Math.max(1, w * h);
      return inter / fArea >= 0.3 && w <= (base.x2 - base.x1) * 1.65 && h <= (base.y2 - base.y1) * 1.65;
    });

    let fx1 = base.x1;
    let fy1 = base.y1;
    let fx2 = base.x2;
    let fy2 = base.y2;

    if (candidates.length > 0) {
      fx1 = Math.min(...candidates.map((c) => c.x1));
      fy1 = Math.min(...candidates.map((c) => c.y1));
      fx2 = Math.max(...candidates.map((c) => c.x2));
      fy2 = Math.max(...candidates.map((c) => c.y2));
    }

    let padLeft = 3.2;
    let padRight = 3.2;
    let padTop = 3.2;
    let padBottom = 3.2;
    for (const sp of textSpans) {
      const cx = (sp.x1 + sp.x2) * 0.5;
      const cy = (sp.y1 + sp.y2) * 0.5;
      const insideFigure = cx >= fx1 + 1 && cx <= fx2 - 1 && cy >= fy1 + 1 && cy <= fy2 - 1;
      if (insideFigure) continue;
      if (sp.y2 >= fy1 - 3 && sp.y1 <= fy2 + 3) {
        if (sp.x1 >= fx2 - 1 && sp.x1 - fx2 < padRight + 1) {
          padRight = Math.max(0.8, sp.x1 - fx2 - 1.2);
        }
        if (sp.x2 <= fx1 + 1 && fx1 - sp.x2 < padLeft + 1) {
          padLeft = Math.max(0.8, fx1 - sp.x2 - 1.2);
        }
      }
      if (sp.x2 >= fx1 - 3 && sp.x1 <= fx2 + 3) {
        if (sp.y1 >= fy2 - 1 && sp.y1 - fy2 < padBottom + 1) {
          padBottom = Math.max(0.8, sp.y1 - fy2 - 1.2);
        }
        if (sp.y2 <= fy1 + 1 && fy1 - sp.y2 < padTop + 1) {
          padTop = Math.max(0.8, fy1 - sp.y2 - 1.2);
        }
      }
    }

    if (recoverableText) setAttachStrippedToQ2(true);
    setCropBox(
      clampRect({
        x1: fx1 - padLeft,
        y1: fy1 - padTop,
        x2: fx2 + padRight,
        y2: fy2 + padBottom,
      })
    );
  };

  const clientToPdfPt = (clientX: number, clientY: number): { x: number; y: number } => {
    const el = overlayRef.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    const rx = r.width > 0 ? (clientX - r.left) / r.width : 0;
    const ry = r.height > 0 ? (clientY - r.top) / r.height : 0;
    return {
      x: Math.max(0, Math.min(pageSize.w, rx * pageSize.w)),
      y: Math.max(0, Math.min(pageSize.h, ry * pageSize.h)),
    };
  };

  const startPointerDrag = (e: React.PointerEvent<HTMLElement>, handle: CropDragHandle) => {
    e.preventDefault();
    e.stopPropagation();
    const pt = clientToPdfPt(e.clientX, e.clientY);
    const startBox =
      handle === "draw" ? { x1: pt.x, y1: pt.y, x2: pt.x + 8, y2: pt.y + 8 } : { ...cropBox };
    dragRef.current = {
      handle,
      startPtX: pt.x,
      startPtY: pt.y,
      startBox,
    };
    if (handle === "draw") {
      setCropBox(clampRect(startBox));
    }
    try {
      overlayRef.current?.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragRef.current;
    if (!st) return;
    const pt = clientToPdfPt(e.clientX, e.clientY);
    const dx = pt.x - st.startPtX;
    const dy = pt.y - st.startPtY;
    const b = st.startBox;

    if (st.handle === "move") {
      const w = b.x2 - b.x1;
      const h = b.y2 - b.y1;
      const nx1 = Math.max(0, Math.min(pageSize.w - w, b.x1 + dx));
      const ny1 = Math.max(0, Math.min(pageSize.h - h, b.y1 + dy));
      setCropBox(clampRect({ x1: nx1, y1: ny1, x2: nx1 + w, y2: ny1 + h }));
      return;
    }

    if (st.handle === "draw") {
      setCropBox(clampRect({ x1: st.startPtX, y1: st.startPtY, x2: pt.x, y2: pt.y }));
      return;
    }

    let { x1, y1, x2, y2 } = b;
    if (st.handle.includes("w")) x1 = Math.min(x2 - 8, b.x1 + dx);
    if (st.handle.includes("e")) x2 = Math.max(x1 + 8, b.x2 + dx);
    if (st.handle.includes("n")) y1 = Math.min(y2 - 8, b.y1 + dy);
    if (st.handle.includes("s")) y2 = Math.max(y1 + 8, b.y2 + dy);
    setCropBox(clampRect({ x1, y1, x2, y2 }));
  };

  const handlePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    try {
      overlayRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  const handleConfirmApply = async () => {
    const srcCanvas = hiDpiCanvasRef.current;
    if (!srcCanvas) return;
    setApplying(true);
    try {
      const sx = Math.max(0, Math.round(cropBox.x1 * PT_TO_PX));
      const sy = Math.max(0, Math.round(cropBox.y1 * PT_TO_PX));
      const sw = Math.max(12, Math.min(srcCanvas.width - sx, Math.round((cropBox.x2 - cropBox.x1) * PT_TO_PX)));
      const sh = Math.max(12, Math.min(srcCanvas.height - sy, Math.round((cropBox.y2 - cropBox.y1) * PT_TO_PX)));

      const outCanvas = document.createElement("canvas");
      outCanvas.width = sw;
      outCanvas.height = sh;
      const outCtx = outCanvas.getContext("2d");
      if (!outCtx) throw new Error("출력 캔버스 생성 실패");
      outCtx.fillStyle = "#ffffff";
      outCtx.fillRect(0, 0, sw, sh);
      outCtx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

      const dataUrl = outCanvas.toDataURL("image/png");
      const fileName = `recrop_p${pageLabel}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`;

      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "upload_image",
          imageBase64: dataUrl,
          fileName,
          contentType: "image/png",
          hiDpiIngest: true,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success || !json?.publicUrl) {
        throw new Error(json?.error || "300dpi 재크롭 이미지 업로드에 실패했습니다.");
      }

      const nextBox: Record<string, any> = {
        ...(initialBox && typeof initialBox === "object" ? initialBox : {}),
        x1: cropBox.x1,
        y1: cropBox.y1,
        x2: cropBox.x2,
        y2: cropBox.y2,
        width: Math.round((cropBox.x2 - cropBox.x1) * 100) / 100,
        height: Math.round((cropBox.y2 - cropBox.y1) * 100) / 100,
        page: pageLabel,
        page_width: pageSize.w,
        page_height: pageSize.h,
        dpi: DPI,
        file: json.storagePath || `ingest/${fileName}`,
        norm: [
          Number((cropBox.x1 / pageSize.w).toFixed(4)),
          Number((cropBox.y1 / pageSize.h).toFixed(4)),
          Number((cropBox.x2 / pageSize.w).toFixed(4)),
          Number((cropBox.y2 / pageSize.h).toFixed(4)),
        ],
      };

      onApplyCrop(
        slot,
        json.publicUrl,
        nextBox,
        attachStrippedToQ2 && recoverableText ? recoverableText : undefined
      );
    } catch (e: any) {
      alert(e?.message || "원본 PDF 재타겟팅 적용 중 오류가 발생했습니다.");
    } finally {
      setApplying(false);
    }
  };

  const handleUploadAndInsertStemTag = async (tagType: "도형" | "오른쪽도형") => {
    if (!onInsertStemFigure) return;
    const srcCanvas = hiDpiCanvasRef.current;
    if (!srcCanvas) return;
    setApplying(true);
    try {
      const sx = Math.max(0, Math.round(cropBox.x1 * PT_TO_PX));
      const sy = Math.max(0, Math.round(cropBox.y1 * PT_TO_PX));
      const sw = Math.max(12, Math.min(srcCanvas.width - sx, Math.round((cropBox.x2 - cropBox.x1) * PT_TO_PX)));
      const sh = Math.max(12, Math.min(srcCanvas.height - sy, Math.round((cropBox.y2 - cropBox.y1) * PT_TO_PX)));

      const outCanvas = document.createElement("canvas");
      outCanvas.width = sw;
      outCanvas.height = sh;
      const outCtx = outCanvas.getContext("2d");
      if (!outCtx) throw new Error("출력 캔버스 생성 실패");
      outCtx.fillStyle = "#ffffff";
      outCtx.fillRect(0, 0, sw, sh);
      outCtx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

      const dataUrl = outCanvas.toDataURL("image/png");
      const fileName = `stemfig_p${pageLabel}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`;

      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "upload_image",
          imageBase64: dataUrl,
          fileName,
          contentType: "image/png",
          hiDpiIngest: true,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success || !json?.publicUrl) {
        throw new Error(json?.error || "300dpi 본문 도형 업로드에 실패했습니다.");
      }
      onInsertStemFigure(tagType, json.publicUrl);
    } catch (e: any) {
      alert(e?.message || "본문 도형 삽입 중 오류가 발생했습니다.");
    } finally {
      setApplying(false);
    }
  };

  const leftPct = (cropBox.x1 / pageSize.w) * 100;
  const topPct = (cropBox.y1 / pageSize.h) * 100;
  const widthPct = ((cropBox.x2 - cropBox.x1) / pageSize.w) * 100;
  const heightPct = ((cropBox.y2 - cropBox.y1) / pageSize.h) * 100;

  return (
    <div className="rounded-xl border-2 border-indigo-400 bg-white p-3.5 space-y-3 shadow-md">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2.5">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="px-2.5 py-0.5 rounded-md bg-indigo-600 text-white text-xs font-black">
            🎯 원본 PDF 300dpi 정밀 재타겟팅 ({slot === "img1" ? "메인 이미지" : "보조 이미지"} · p.{pageLabel})
          </span>
          <div className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 overflow-hidden">
            <button
              type="button"
              disabled={loading || activePdfPage <= 1}
              onClick={() => setActivePdfPage((p) => Math.max(1, p - 1))}
              className="px-2 py-0.5 text-[11px] font-extrabold text-slate-700 hover:bg-slate-200 disabled:opacity-40"
              title="인디자인 양면 펼침 등으로 도형이 이전 쪽에 있을 때 이전 PDF 쪽을 엽니다"
            >
              ◀ 이전 쪽
            </button>
            <span className="px-2 py-0.5 text-[11px] font-black text-indigo-700 border-x border-slate-200 bg-white">
              p.{activePdfPage}
            </span>
            <button
              type="button"
              disabled={loading}
              onClick={() => setActivePdfPage((p) => p + 1)}
              className="px-2 py-0.5 text-[11px] font-extrabold text-slate-700 hover:bg-slate-200 disabled:opacity-40"
              title="인디자인 양면 펼침 등으로 도형이 다음 쪽(예: 62쪽 문항의 63쪽 도형)에 있을 때 다음 PDF 쪽을 엽니다"
            >
              다음 쪽 ▶
            </button>
          </div>
          <span className="text-[11px] font-semibold text-slate-500">
            파란 테두리·모서리를 드래그하거나 아래 원클릭 자동 타겟팅 버튼을 누르세요
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 text-xs font-extrabold"
        >
          ✕ 접기
        </button>
      </div>

      {loading ? (
        <div className="py-12 text-center text-xs font-bold text-indigo-700 animate-pulse">
          원본 벡터 PDF 페이지(p.{activePdfPage})를 300dpi로 불러오는 중입니다...
        </div>
      ) : errMsg ? (
        <div className="rounded-lg bg-rose-50 border border-rose-200 p-3 text-xs font-bold text-rose-700">
          ⚠️ {errMsg}
        </div>
      ) : (
        <>
          {/* 원클릭 스마트 자동 타겟팅 + 미세 확장 툴바 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={handleAutoIncludeSubMarkerOnly}
              className="px-2.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-black shadow-2xs"
              title="우측·하단 경계는 유지하고 좌상단의 잘리거나 빠진 서브번호 '(1)'~'(6)' 만 온전히 포함하도록 잡습니다"
            >
              🔢 서브번호 포함 타겟팅
            </button>
            <button
              type="button"
              onClick={handleAutoTargetFullExpression}
              className="px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black shadow-2xs"
              title="소문항 번호((1)/(2)) + 도형 + 같은 줄/바로 아래의 잘린 식·빈칸('예각 : □개' 등)까지 글자 잘림 없이 한 번에 감쌉니다"
            >
              🎯 식·빈칸·번호까지 전체 포함
            </button>
            <button
              type="button"
              onClick={handleAutoTargetPureFigure}
              className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black shadow-2xs"
              title="주변 글자('예', '둔', '(2)' 등)가 끼어들지 않게 순수 도형만 타이트하게 잡고, 잘린 식은 하단 텍스트로 분리합니다"
            >
              🎯 순수 도형만 타겟팅{recoverableText ? " (+식 텍스트 분리)" : ""}
            </button>
            <div className="h-4 w-px bg-slate-200 mx-0.5" />
            <button
              type="button"
              onClick={() => setCropBox((b) => clampRect({ ...b, x1: b.x1 - 16 }))}
              className="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold"
            >
              ◀ 좌 확장
            </button>
            <button
              type="button"
              onClick={() => setCropBox((b) => clampRect({ ...b, x2: b.x2 + 24 }))}
              className="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold"
            >
              우 확장 ▶
            </button>
            <button
              type="button"
              onClick={() => setCropBox((b) => clampRect({ ...b, y1: b.y1 - 14 }))}
              className="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold"
            >
              ▲ 상 확장
            </button>
            <button
              type="button"
              onClick={() => setCropBox((b) => clampRect({ ...b, y2: b.y2 + 20 }))}
              className="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold"
            >
              ▼ 하 확장
            </button>
            <button
              type="button"
              onClick={() => {
                setAttachStrippedToQ2(false);
                setCropBox(originBox);
              }}
              className="px-2 py-1 rounded-md bg-white hover:bg-slate-100 border border-slate-200 text-slate-500 text-[11px] font-bold"
            >
              ↺ 초기 영역
            </button>
          </div>

          {recoverableText && (
            <label className="flex items-center gap-2 rounded-lg bg-amber-50 border border-amber-200 px-3 py-1.5 text-xs font-bold text-amber-900 cursor-pointer">
              <input
                type="checkbox"
                checked={attachStrippedToQ2}
                onChange={(e) => setAttachStrippedToQ2(e.target.checked)}
                className="rounded border-amber-400 text-indigo-600"
              />
              <span>
                크롭 적용 시 원본에서 생략된 식·빈칸(<code className="px-1 rounded bg-white border">{recoverableText}</code>)을{" "}
                <strong>3. 하단 추가 발문</strong>에 함께 채우기 (도형만 크롭할 때 유용)
              </span>
            </label>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
            {/* 좌측: 원본 PDF 페이지 드래그 뷰어 */}
            <div
              ref={scrollWrapRef}
              className="lg:col-span-8 max-h-[380px] overflow-y-auto rounded-xl border border-slate-300 bg-slate-200 p-2"
            >
              <div
                ref={overlayRef}
                onPointerDown={(e) => startPointerDrag(e, "draw")}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerEnd}
                onPointerCancel={handlePointerEnd}
                className="relative w-full bg-white shadow-sm cursor-crosshair select-none touch-none overflow-hidden"
              >
                <canvas ref={displayCanvasRef} className="w-full h-auto block pointer-events-none" />

                {/* 크롭 선택 박스 + 8방향 드래그 핸들 */}
                <div
                  onPointerDown={(e) => startPointerDrag(e, "move")}
                  style={{
                    left: `${leftPct}%`,
                    top: `${topPct}%`,
                    width: `${widthPct}%`,
                    height: `${heightPct}%`,
                    boxShadow: "0 0 0 9999px rgba(15, 23, 42, 0.42)",
                  }}
                  className="absolute border-2 border-indigo-500 cursor-move"
                >
                  {(
                    [
                      ["nw", "-top-1.5 -left-1.5 cursor-nwse-resize"],
                      ["n", "-top-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize"],
                      ["ne", "-top-1.5 -right-1.5 cursor-nesw-resize"],
                      ["e", "top-1/2 -right-1.5 -translate-y-1/2 cursor-ew-resize"],
                      ["se", "-bottom-1.5 -right-1.5 cursor-nwse-resize"],
                      ["s", "-bottom-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize"],
                      ["sw", "-bottom-1.5 -left-1.5 cursor-nesw-resize"],
                      ["w", "top-1/2 -left-1.5 -translate-y-1/2 cursor-ew-resize"],
                    ] as const
                  ).map(([hKey, posCls]) => (
                    <div
                      key={hKey}
                      onPointerDown={(e) => startPointerDrag(e, hKey)}
                      className={`absolute w-3 h-3 rounded-xs bg-white border-2 border-indigo-600 shadow-xs ${posCls}`}
                    />
                  ))}
                </div>
              </div>
            </div>

            {/* 우측: 실시간 300dpi 크롭 결과 미리보기 + 확정 버튼 */}
            <div className="lg:col-span-4 rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-black text-indigo-900">🔍 300dpi 크롭 미리보기</span>
                <span className="text-[10px] font-mono font-bold text-slate-500">
                  {Math.round(cropBox.x2 - cropBox.x1)}×{Math.round(cropBox.y2 - cropBox.y1)}pt
                </span>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-2.5 min-h-[120px] max-h-[230px] overflow-auto flex items-center justify-center">
                {previewDataUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={previewDataUrl} alt="300dpi 크롭 미리보기" className="max-w-full max-h-[205px] object-contain" />
                ) : (
                  <span className="text-xs text-slate-400">영역을 선택하세요</span>
                )}
              </div>
              <button
                type="button"
                disabled={applying}
                onClick={() => void handleConfirmApply()}
                className="w-full py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black shadow-sm disabled:opacity-50"
              >
                {applying ? "300dpi 크롭 업로드 중..." : "✅ 이 영역으로 300dpi 고화질 적용"}
              </button>
              {onInsertStemFigure && (
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    disabled={applying}
                    onClick={() => void handleUploadAndInsertStemTag("도형")}
                    className="py-1.5 px-2 rounded-lg bg-white hover:bg-emerald-50 border border-emerald-300 text-emerald-800 text-[11px] font-black shadow-2xs disabled:opacity-50"
                    title="메인/보조 슬롯을 덮어쓰지 않고 1. 문제 텍스트 커서 위치에 독립 [도형:URL] 카드로 추가합니다 (발문 안에 그림이 2개 이상일 때 유용)"
                  >
                    ➕ 본문 [도형] 삽입
                  </button>
                  <button
                    type="button"
                    disabled={applying}
                    onClick={() => void handleUploadAndInsertStemTag("오른쪽도형")}
                    className="py-1.5 px-2 rounded-lg bg-white hover:bg-sky-50 border border-sky-300 text-sky-800 text-[11px] font-black shadow-2xs disabled:opacity-50"
                    title="'오른쪽 그림에서...' 문단 바로 뒤에 넣으면 왼쪽에 발문 텍스트, 오른쪽에 300dpi 순수 도형을 나란히 배치합니다"
                  >
                    ◫ [오른쪽도형] 삽입
                  </button>
                </div>
              )}
              <p className="text-[11px] leading-snug text-slate-500 font-medium">
                적용 후 하단 <strong>💾 DB 저장 및 칠판 즉시 반영</strong>을 누르면 교재와 문제은행에 영구 저장됩니다.
              </p>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

