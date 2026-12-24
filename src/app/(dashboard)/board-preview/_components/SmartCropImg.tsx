"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { getCleanUrl } from "@/utils/examRenderUtils";
import { normalizeLogicaSvgTypographyAndStyle } from "@/lib/logicaPublisherImageStyle";
import { BoardImageScaleContext, DEFAULT_BOARD_IMG_SCALE, normalizeImageScaleKey } from "../_lib/typesAndThemes";

/**
 * 300dpi 크롭 PNG 이미지를 원본 인디자인 포인트(pt) 비례 크기(기본 1pt ≈ 2.5px, 11pt 본문 ≈ 27px)로
 * 자동 확대 렌더링하되, 구버전 저해상도(96~144dpi) 레거시 이미지가 들어와도 작게 축소되지 않도록 보정합니다.
 * - 세로로 긴 이미지에서 CSS maxHeight + objectFit: contain 때문에 오른쪽에 빈 흰 박스가 남거나 확대가 막히던 문제를 해결했습니다.
 * - 각 이미지 위에서 [➖ / ➕ / ↔ 가로 최대 / ↺] 버튼 또는 우하단 드래그 핸들(↘)로 개별 강제 확대·축소 후 DB에 영구 저장할 수 있습니다.
 */
export function SmartCropImg({
  src,
  scale = DEFAULT_BOARD_IMG_SCALE,
  maxHeightVh = 54,
  className = "",
  alt = "",
  disableResizeControls = false,
}: {
  src: string;
  scale?: number;
  maxHeightVh?: number;
  className?: string;
  alt?: string;
  disableResizeControls?: boolean;
}) {
  const [naturalDim, setNaturalDim] = useState<{ w: number; h: number } | null>(null);
  const [dragScale, setDragScale] = useState<number | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const ctx = React.useContext(BoardImageScaleContext);

  const cleanSrc = getCleanUrl(src);
  const imageKey = useMemo(() => normalizeImageScaleKey(src), [src]);
  const isHiDpiIngest = cleanSrc.includes("/ingest/");

  const savedCustom = ctx.scales[imageKey];
  const hasSavedCustom = typeof savedCustom === "number" && Number.isFinite(savedCustom);
  const activeCustom: number | null = dragScale !== null ? dragScale : hasSavedCustom ? savedCustom : null;
  const isFitFullWidth = activeCustom === -1 || scale >= 2.3;

  const baseUnscaledWidth = useMemo(() => {
    if (!naturalDim || naturalDim.w <= 0) return undefined;
    if (isHiDpiIngest) {
      const thinStripBoost = naturalDim.h > 0 && naturalDim.h <= 125 ? 1.16 : 1.0;
      return Math.max(80, Math.round(naturalDim.w * 0.62 * thinStripBoost));
    }
    const tinyLegacyBoost = naturalDim.w < 360 ? 1.75 : 1.42;
    return Math.max(80, Math.round(naturalDim.w * tinyLegacyBoost));
  }, [naturalDim, isHiDpiIngest]);

  const targetCssWidth = useMemo(() => {
    if (!baseUnscaledWidth || !naturalDim || isFitFullWidth) return undefined;
    // 개별 수동 배율(activeCustom > 0)이거나 상단 전체 배율이 '그림 최대(1.25)' 이상이면 세로 높이 제한(54vh)을 완전히 해제하여 강제 확대!
    if (activeCustom !== null && activeCustom > 0) {
      return Math.round(baseUnscaledWidth * activeCustom);
    }
    const desiredW = Math.round(baseUnscaledWidth * scale);
    if (scale >= 1.24) {
      return desiredW;
    }
    // 기본 자동 모드에서도 CSS objectFit: contain 대신 실제 가로폭을 비율대로 계산하여 오른쪽 빈 흰 여백 박스가 절대 생기지 않게 하고,
    // 생각 열기처럼 폭이 넓은 통문서 이미지(baseUnscaledWidth >= 650)는 기본 세로 허용치를 72vh로 넉넉히 부여
    const effVh =
      (baseUnscaledWidth >= 650 ? Math.max(maxHeightVh, 72) : maxHeightVh) * Math.min(1, scale);
    const vhPx = ((typeof window !== "undefined" ? window.innerHeight : 900) * effVh) / 100;
    const projectedH = (desiredW * naturalDim.h) / Math.max(1, naturalDim.w);
    if (projectedH > vhPx && naturalDim.h > 0) {
      return Math.max(160, Math.round((vhPx * naturalDim.w) / naturalDim.h));
    }
    return desiredW;
  }, [baseUnscaledWidth, naturalDim, activeCustom, scale, maxHeightVh, isFitFullWidth]);

  const canResize = Boolean(ctx.interactive && ctx.onCommitScale && !disableResizeControls && imageKey);

  const snapImageScale = (ratio: number): number => {
    const clamped = Math.min(4.5, Math.max(0.3, ratio));
    return Math.round(Math.round(clamped * 20) * 5) / 100;
  };

  const getCurrentRenderedRatio = (): number => {
    const base = baseUnscaledWidth || 400;
    if (activeCustom !== null && activeCustom > 0) return snapImageScale(activeCustom);
    const rectW = imgRef.current?.getBoundingClientRect().width;
    if (rectW && rectW > 20) {
      const measured = Math.min(4.5, Math.max(0.3, rectW / base));
      // 세로 높이 제한으로 실제 표시 폭이 기본 scale보다 3% 이상 축소된 경우에만 실측치에서 시작하고,
      // 그렇지 않으면 1px 반올림 오차(79%, 81%) 없이 현재 기준 scale(예: 80%)에서 정확히 출발
      if (Math.abs(measured - scale) >= 0.03) {
        return snapImageScale(measured);
      }
    }
    return snapImageScale(scale);
  };

  const handleStepZoom = (delta: number) => {
    if (!ctx.onCommitScale) return;
    const cur = getCurrentRenderedRatio();
    const next = snapImageScale(cur + delta);
    ctx.onCommitScale(imageKey, next);
  };

  const handleToggleFitWidth = () => {
    if (!ctx.onCommitScale) return;
    ctx.onCommitScale(imageKey, activeCustom === -1 ? null : -1);
  };

  const handleResetScale = () => {
    if (!ctx.onCommitScale) return;
    ctx.onCommitScale(imageKey, null);
  };

  const handleResizeDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!canResize || !ctx.onCommitScale) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = imgRef.current?.getBoundingClientRect().width || targetCssWidth || 360;
    const base = baseUnscaledWidth || Math.max(160, startW);
    const initialRatio =
      activeCustom !== null && activeCustom > 0 ? snapImageScale(activeCustom) : snapImageScale(startW / base);
    let latestRatio = initialRatio;
    let moved = false;
    setDragScale(latestRatio);

    const onMove = (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - startX) >= 2) moved = true;
      const nextW = Math.max(110, startW + (ev.clientX - startX));
      latestRatio = snapImageScale(nextW / base);
      setDragScale(latestRatio);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setDragScale(null);
      if (moved) {
        ctx.onCommitScale?.(imageKey, latestRatio);
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const imgEl = (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={imgRef}
      src={cleanSrc}
      alt={alt}
      onLoad={(e) => {
        const w = e.currentTarget.naturalWidth;
        const h = e.currentTarget.naturalHeight;
        if (w > 0 && h > 0) setNaturalDim({ w, h });
      }}
      style={
        isFitFullWidth
          ? {
              width: "9999px",
              maxWidth: "100%",
              height: "auto",
              display: "block",
            }
          : targetCssWidth
            ? {
                width: `${targetCssWidth}px`,
                maxWidth: "100%",
                height: "auto",
                display: "block",
              }
            : {
                maxWidth: "100%",
                maxHeight: `${Math.round(maxHeightVh * Math.min(1, scale))}vh`,
                height: "auto",
                display: "block",
              }
      }
      className={className}
    />
  );

  if (!canResize) {
    return imgEl;
  }

  const badgeLabel =
    activeCustom === -1
      ? "가로 100%"
      : activeCustom !== null
        ? `${Math.round(activeCustom * 100)}%`
        : `${Math.round(scale * 100)}%`;

  return (
    <div
      className="relative group/crop inline-block w-fit align-top max-w-full"
    >
      {imgEl}

      {/* 마우스 오버 시(또는 수동 배율 적용 중) 우상단 개별 이미지 강제 크기 조절 미니 툴바 */}
      <div
        onClick={(e) => e.stopPropagation()}
        className={`absolute top-1.5 right-1.5 z-10 flex items-center gap-1 rounded-full bg-slate-900/85 text-white px-2 py-0.5 text-[11px] font-extrabold shadow-md backdrop-blur-2xs transition-opacity ${
          dragScale !== null
            ? "opacity-100"
            : activeCustom !== null
              ? "opacity-85 group-hover/crop:opacity-100"
              : "opacity-0 group-hover/crop:opacity-100"
        }`}
      >
        <button
          type="button"
          onClick={(e) => handleStepZoom(e.shiftKey ? -0.2 : -0.05)}
          className="px-1.5 py-0.5 rounded hover:bg-white/20 leading-none"
          title="이 이미지 5% 축소 (Shift+클릭 시 -20%)"
        >
          ➖
        </button>
        <span className="px-1 text-[10.5px] text-sky-300 select-none tabular-nums">
          {badgeLabel || "크기"}
        </span>
        <button
          type="button"
          onClick={(e) => handleStepZoom(e.shiftKey ? 0.2 : 0.05)}
          className="px-1.5 py-0.5 rounded hover:bg-white/20 leading-none"
          title="이 이미지 5% 확대 (Shift+클릭 시 +20%, 세로 제한 해제)"
        >
          ➕
        </button>
        <button
          type="button"
          onClick={handleToggleFitWidth}
          className={`px-1.5 py-0.5 rounded leading-none ${
            activeCustom === -1 ? "bg-amber-400 text-slate-950" : "hover:bg-white/20 text-amber-300"
          }`}
          title="칠판 카드 가로 폭 100%에 맞춰 강제 최대 확대"
        >
          ↔ 가로최대
        </button>
        {activeCustom !== null && (
          <button
            type="button"
            onClick={handleResetScale}
            className="px-1.5 py-0.5 rounded hover:bg-rose-500/40 text-slate-300 hover:text-white leading-none"
            title="수동 배율을 해제하고 기본 크기로 되돌립니다"
          >
            ↺
          </button>
        )}
      </div>

      {/* 우하단 모서리 드래그 리사이즈 핸들 */}
      <div
        onPointerDown={handleResizeDragStart}
        title="모서리를 잡고 좌우로 드래그하여 이미지 크기를 자유롭게 늘리거나 줄입니다 (자동 저장)"
        className={`absolute bottom-1 right-1 z-10 w-5 h-5 rounded-md bg-slate-900/80 hover:bg-sky-500 text-white hover:text-slate-950 flex items-center justify-center text-[11px] font-black cursor-nwse-resize shadow-xs select-none transition-opacity ${
          dragScale !== null ? "opacity-100 bg-sky-400 text-slate-950" : "opacity-0 group-hover/crop:opacity-100"
        }`}
      >
        ↘
      </div>
    </div>
  );
}

