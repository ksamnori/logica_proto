// src/lib/hq/overlayBackStack.ts
"use client";

interface OverlayEntry {
  id: string;
  close: () => void;
  pushedHistory: boolean;
}

const stack: OverlayEntry[] = [];
let popListenerAttached = false;
let suppressNextPop = false;

function ensurePopListener(): void {
  if (popListenerAttached || typeof window === "undefined") return;
  popListenerAttached = true;
  window.addEventListener("popstate", () => {
    if (suppressNextPop) {
      suppressNextPop = false;
      return;
    }
    const top = stack.pop();
    if (top) {
      top.pushedHistory = false;
      top.close();
    }
  });
}

export function pushHqOverlayBackHandler(onClose: () => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  ensurePopListener();

  const id = `ov-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  let pushedHistory = false;
  try {
    window.history.pushState({ __hqOverlayId: id }, "");
    pushedHistory = true;
  } catch {
    pushedHistory = false;
  }

  const entry: OverlayEntry = {
    id,
    close: onClose,
    pushedHistory,
  };
  stack.push(entry);

  return () => {
    const idx = stack.findIndex((item: OverlayEntry) => item.id === id);
    if (idx === -1) return;
    const [removed] = stack.splice(idx, 1);
    if (removed.pushedHistory) {
      try {
        suppressNextPop = true;
        window.history.back();
        window.setTimeout(() => {
          suppressNextPop = false;
        }, 120);
      } catch {
        suppressNextPop = false;
      }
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
  if (top.pushedHistory && typeof window !== "undefined") {
    try {
      suppressNextPop = true;
      window.history.back();
      window.setTimeout(() => {
        suppressNextPop = false;
      }, 120);
    } catch {
      suppressNextPop = false;
    }
  }
  top.close();
  return true;
}

export function hasOpenHqOverlay(): boolean {
  return stack.length > 0;
}
