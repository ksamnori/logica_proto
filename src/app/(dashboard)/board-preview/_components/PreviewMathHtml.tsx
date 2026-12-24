"use client";

import React, { useEffect, useMemo, useRef } from "react";
import { typesetAdminMathInElement } from "@/lib/mathJaxFontConfig";
import { BoardImageScaleContext, DEFAULT_BOARD_IMG_SCALE } from "../_lib/typesAndThemes";
import { parseBoardHtmlWithStemFigures } from "../_lib/boardMathHtml";
import { SmartCropImg } from "./SmartCropImg";

/**
 * React 19 에서 부모 재렌더 시 새 `{ __html }` 객체가 전달되어 MathJax `<mjx-container>` 가 초기화되는 현상을 방지하는 메모이즈 수식 블록
 */
export const PreviewMathHtml = React.memo(function PreviewMathHtml({
  html,
  className,
  as = "div",
}: {
  html: string;
  className?: string;
  as?: "div" | "span";
}) {
  const ref = useRef<HTMLElement>(null);
  const scaleCtx = React.useContext(BoardImageScaleContext);
  const parsedSegments = useMemo(
    () => (as === "span" ? null : parseBoardHtmlWithStemFigures(html)),
    [html, as]
  );
  const innerHtml = useMemo(() => ({ __html: html }), [html]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (html.includes("$") || html.includes("\\(") || html.includes("\\[") || html.includes("\\begin{")) {
      void typesetAdminMathInElement(el);
    }
  }, [html]);

  if (as === "span") {
    return <span ref={ref as React.RefObject<HTMLSpanElement>} className={className} dangerouslySetInnerHTML={innerHtml} />;
  }
  if (parsedSegments) {
    const baseScale = scaleCtx.globalScale ?? DEFAULT_BOARD_IMG_SCALE;
    return (
      <div ref={ref as React.RefObject<HTMLDivElement>} className={`${className || ""} space-y-2.5`}>
        {parsedSegments.map((seg, idx) => {
          if (seg.kind === "html") {
            return <div key={idx} dangerouslySetInnerHTML={{ __html: seg.html }} />;
          }
          if (seg.kind === "fig") {
            return (
              <div key={idx} className="pt-1 pb-0.5 w-full flex justify-start">
                <div
                  className="w-fit max-w-full flex justify-center"
                  style={{ minWidth: "min(100%, calc(93.33% - 72px))" }}
                >
                  <SmartCropImg
                    src={seg.url}
                    scale={baseScale * seg.mult}
                    className="rounded-xl bg-white p-2.5 border border-slate-200/90"
                  />
                </div>
              </div>
            );
          }
          return (
            <div key={idx} className="flex flex-col md:flex-row md:items-start justify-between gap-5">
              <div className="flex-1 min-w-0" dangerouslySetInnerHTML={{ __html: seg.leftHtml }} />
              <div className="shrink-0 max-w-full flex items-start">
                <SmartCropImg
                  src={seg.url}
                  scale={baseScale * seg.mult}
                  className="rounded-xl bg-white p-2.5 border border-slate-200/90"
                />
              </div>
            </div>
          );
        })}
      </div>
    );
  }
  return <div ref={ref as React.RefObject<HTMLDivElement>} className={className} dangerouslySetInnerHTML={innerHtml} />;
});

