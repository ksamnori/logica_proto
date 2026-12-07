// src/lib/hq/overlayBackStack.ts
"use client";

interface OverlayEntry {
  id: string;
  close: () => void;
}

const stack: OverlayEntry[] = [];

/**
 * 오버레이(첨부 이미지 원본 라이트박스·문서 미리보기 등) 닫기 스택 등록.
 * - 주의: Next.js App Router 환경에서 window.history.pushState / history.back() 을 호출하면
 *   라우터 히스토리 트리가 훼손되어 리렌더링·닫기 시 전혀 다른 이전 페이지로 튕기는 현상이 발생하므로
 *   브라우저 History API 를 건드리지 않고 순수 인메모리 스택으로만 관리합니다.
 * - 안드로이드 APK 물리 뒤로가기 버튼은 consumeTopHqOverlayBack() 이 이 스택을 직접 소비합니다.
 */
function notifyOverlayStackChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("hq:overlay-stack-change"));
}

export function pushHqOverlayBackHandler(onClose: () => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  const id = `ov-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const entry: OverlayEntry = {
    id,
    close: onClose,
  };
  stack.push(entry);
  notifyOverlayStackChanged();

  return () => {
    const idx = stack.findIndex((item: OverlayEntry) => item.id === id);
    if (idx !== -1) {
      stack.splice(idx, 1);
      notifyOverlayStackChanged();
    }
  };
}

/**
 * 안드로이드 물리 뒤로가기 버튼 입력 시 최상단 오버레이(원본 이미지/문서 뷰어)가 열려 있으면 닫고 true 반환
 */
export function consumeTopHqOverlayBack(): boolean {
  if (stack.length === 0) return false;
  const top = stack.pop();
  if (!top) return false;
  notifyOverlayStackChanged();
  top.close();
  return true;
}

export function hasOpenHqOverlay(): boolean {
  return stack.length > 0;
}

export function getHqOverlayStackCount(): number {
  return stack.length;
}
