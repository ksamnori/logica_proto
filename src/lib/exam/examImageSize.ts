// 시험지 뷰어의 이미지 크기 계산 (문항에 저장된 너비 + 문제지별 배율)
import { getTextCapWidth } from "./imageTextSize";

/** all: 문제지 전체 배율(%), items: "문항ID__img1" 별 추가 배율(%) */
export interface ExamImageScale {
  all: number;
  items: Record<string, number>;
}

export const IMAGE_SCALE_MIN = 30;
export const IMAGE_SCALE_MAX = 200;
export const createDefaultImageScale = (): ExamImageScale => ({ all: 100, items: {} });

export const clampImageScale = (v: unknown): number => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return 100;
  return Math.min(IMAGE_SCALE_MAX, Math.max(IMAGE_SCALE_MIN, n));
};

export function parseImageScale(raw: unknown): ExamImageScale {
  const src = (raw && typeof raw === "object" ? raw : {}) as { all?: unknown; items?: unknown };
  const items: Record<string, number> = {};
  if (src.items && typeof src.items === "object") {
    Object.entries(src.items as Record<string, unknown>).forEach(([key, v]) => {
      const n = clampImageScale(v);
      if (n !== 100) items[key] = n;
    });
  }
  return { all: clampImageScale(src.all ?? 100), items };
}

export const isDefaultImageScale = (s: ExamImageScale): boolean =>
  s.all === 100 && Object.keys(s.items).length === 0;

function parseBox(box: unknown): Record<string, unknown> | null {
  let parsed: unknown = box;
  for (let i = 0; i < 4 && typeof parsed === "string"; i++) {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

/** Step 2에서 사람이 직접 정한 너비라는 표시. 글자 크기에 따른 자동 축소를 하지 않는다 */
export const BOX_WIDTH_UNIT_PCT = "pct";
export const isUserSizedBox = (box: unknown): boolean => parseBox(box)?.width_unit === BOX_WIDTH_UNIT_PCT;

/** 저장된 너비(%)를 읽는다. 0.6 같은 비율 값은 60%로 본다 (Step 2와 같은 기준). 없으면 null */
export function readBoxWidthPct(box: unknown): number | null {
  const w = Number(parseBox(box)?.width);
  if (!Number.isFinite(w) || w <= 0) return null;
  if (w <= 1) return Math.max(20, Math.round(w * 100));
  return Math.min(100, w);
}

// 너비를 모르는 이미지는 원본 픽셀 크기가 있어야 배율을 곱할 수 있어 미리 읽어 둔다
const naturalWidths = new Map<string, number>();

export async function preloadNaturalWidths(urls: string[]): Promise<void> {
  const targets = Array.from(new Set(urls)).filter((u) => u && !naturalWidths.has(u));
  await Promise.all(
    targets.map(
      (url) =>
        new Promise<void>((resolve) => {
          const img = new Image();
          img.onload = () => {
            if (img.naturalWidth > 0) naturalWidths.set(url, img.naturalWidth);
            resolve();
          };
          img.onerror = () => resolve();
          img.src = url;
        })
    )
  );
}

const round1 = (n: number) => Math.round(n * 10) / 10;

export function getExamImageStyle(opts: {
  box: unknown;
  url: string;
  col: number;
  split: number;
  imgKey: string;
  scale?: ExamImageScale;
  /** 본문 글자 크기(px). 그림 속 글자가 이에 비해 너무 크면 줄인다 */
  bodyFontPx: number;
  /** 진단·분기평가 고정 양식: 기존 크기를 그대로 유지 */
  fixedLayout?: boolean;
}): string {
  const { box, url, col, split, imgKey, scale, bodyFontPx, fixedLayout = false } = opts;
  const m = scale ? (scale.all / 100) * ((scale.items[imgKey] ?? 100) / 100) : 1;
  const cap = fixedLayout || isUserSizedBox(box) ? null : getTextCapWidth(url, bodyFontPx);
  // 1단(전체 폭)에서는 2단(반폭) 기준 크기가 두 배로 커지지 않도록 줄인다
  const colRatio = col === 1 ? (split === 1 ? 0.55 : 0.48) : 1;
  const pct = readBoxWidthPct(box);
  // 크게 키운 이미지가 종이 아래로 잘리지 않게 높이도 제한
  const heightCap = m > 1 ? " max-height: 1100px;" : "";

  if (pct !== null) {
    return `width: ${round1(Math.min(100, pct * colRatio * m))}%;${cap ? ` max-width: ${Math.round(cap * m)}px;` : ""} height: auto;${heightCap}`;
  }
  const natural = naturalWidths.get(url);
  const width = m !== 1 && natural ? `${Math.round(natural * m)}px` : "auto";
  const maxPct = `${round1(Math.min(100, 100 * colRatio * m))}%`;
  const maxWidth = cap ? `min(${maxPct}, ${Math.round(cap * m)}px)` : maxPct;
  return `width: ${width}; max-width: ${maxWidth}; height: auto;${heightCap}`;
}
