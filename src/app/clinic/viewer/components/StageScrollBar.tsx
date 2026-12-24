// src/app/clinic/viewer/components/StageScrollBar.tsx
"use client";

import React, { useCallback, useEffect, useState } from "react";

interface StageScrollBarProps {
  /** 문제 스테이지를 감싸는 세로 스크롤 컨테이너 */
  scrollRef: React.RefObject<HTMLDivElement | null>;
  /** 문항이 바뀌면 맨 위로 되돌리기 위한 키 */
  qIndex: number;
  /** 손글씨 모드에서만 표시 (캔버스가 터치 스크롤을 막기 때문) */
  enabled: boolean;
}

/**
 * 손글씨 캔버스는 touch-none이라 태블릿에서 밀어서 스크롤할 수 없으므로,
 * 문제가 화면보다 길 때만 필기 영역을 가리지 않는 별도 줄에 이동 버튼을 표시합니다.
 */
export function StageScrollBar({ scrollRef, qIndex, enabled }: StageScrollBarProps) {
  const [overflowing, setOverflowing] = useState(false);
  const [atTop, setAtTop] = useState(true);
  const [atBottom, setAtBottom] = useState(false);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [qIndex, scrollRef]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      const max = el.scrollHeight - el.clientHeight;
      setOverflowing(max > 8);
      setAtTop(el.scrollTop <= 2);
      setAtBottom(el.scrollTop >= max - 2);
    };
    // observe() 직후 콜백이 한 번 호출되어 초기 측정까지 처리됨
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    el.addEventListener("scroll", measure, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", measure);
    };
  }, [scrollRef]);

  const move = useCallback(
    (direction: 1 | -1) => {
      const el = scrollRef.current;
      if (!el) return;
      // 부드러운 스크롤 중에 필기하면 획이 휘므로 즉시 이동
      el.scrollTop += direction * Math.round(el.clientHeight * 0.5);
    },
    [scrollRef]
  );

  if (!enabled || !overflowing) return null;

  const buttonClass =
    "px-5 py-2.5 rounded-xl bg-white border border-blue-200 text-blue-700 text-base font-bold shadow-sm transition-colors active:bg-blue-100 disabled:opacity-40 disabled:cursor-not-allowed";

  return (
    <div className="flex items-center gap-2 px-4 py-2 bg-blue-50 border-b border-blue-100 shrink-0">
      <span className="mr-auto text-sm font-bold text-blue-700 break-keep">
        {atBottom ? "문제의 마지막 부분이에요" : "문제가 아래로 더 이어져요"}
      </span>
      <button type="button" onClick={() => move(-1)} disabled={atTop} className={buttonClass}>
        ▲ 위로
      </button>
      <button type="button" onClick={() => move(1)} disabled={atBottom} className={buttonClass}>
        ▼ 아래로
      </button>
    </div>
  );
}
