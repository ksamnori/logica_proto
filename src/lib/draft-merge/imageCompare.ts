// src/lib/draft-merge/imageCompare.ts
// MAX·PRO 초안의 문항 그림이 같은 그림인지 비교합니다. (테마 배경색 차이는 무시, 글자·선·도형 차이만 잡음)

/** 비교용으로 줄이는 가로 크기 */
export const COMPARE_WIDTH = 720;
/** 한 점의 색 차이가 이보다 크면 다른 점. 테마 배경색 차이(약 20)보다 크고 글자·선보다 작은 값 */
const COLOR_GAP = 60;
/** 자를 때 생기는 어긋남을 허용하는 범위(점) */
const SHIFT = 2;
/** 가로 세로 비율이 이보다 다르면 다른 그림 */
const MAX_RATIO_GAP = 0.03;
/** 16x16 칸 하나에 다른 점이 이만큼 모이면 다른 그림 */
export const MAX_DIFF_IN_CELL = 8;

export interface Pixels {
  data: Uint8Array | Uint8ClampedArray; // RGBA, 흰 바탕에 합쳐진 상태
  width: number;
  height: number;
}

/** 다른 점이 가장 많이 모인 칸의 점 개수 (0이면 같은 그림) */
export function worstCellDiff(a: Pixels, b: Pixels): number {
  const { width: w, height: h } = a;
  const cols = Math.ceil(w / 16);
  const cells = new Uint32Array(cols * Math.ceil(h / 16));
  const near = (p: Pixels, q: Pixels, x: number, y: number) => {
    const i = (y * w + x) * 4;
    for (let dy = -SHIFT; dy <= SHIFT; dy++) {
      for (let dx = -SHIFT; dx <= SHIFT; dx++) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const j = (ny * w + nx) * 4;
        if (
          Math.abs(p.data[i] - q.data[j]) <= COLOR_GAP &&
          Math.abs(p.data[i + 1] - q.data[j + 1]) <= COLOR_GAP &&
          Math.abs(p.data[i + 2] - q.data[j + 2]) <= COLOR_GAP
        ) {
          return true;
        }
      }
    }
    return false;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!near(a, b, x, y) || !near(b, a, x, y)) cells[Math.floor(y / 16) * cols + Math.floor(x / 16)]++;
    }
  }
  return cells.reduce((m, n) => Math.max(m, n), 0);
}

export const ratioDiffers = (a: { width: number; height: number }, b: { width: number; height: number }) =>
  Math.abs(a.width / a.height / (b.width / b.height) - 1) > MAX_RATIO_GAP;

export type ImageVerdict = "SAME" | "DIFFERENT" | "UNKNOWN";

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("그림을 불러오지 못했습니다."));
    img.src = url;
  });
}

function toPixels(img: HTMLImageElement, width: number, height: number): Pixels {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("canvas를 쓸 수 없습니다.");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, width, height);
  return { data: ctx.getImageData(0, 0, width, height).data, width, height };
}

/** 브라우저에서 두 그림을 비교. 불러오지 못하면 UNKNOWN (사람이 확인) */
export async function compareImages(urlA: string, urlB: string): Promise<ImageVerdict> {
  if (urlA === urlB) return "SAME";
  try {
    const [a, b] = await Promise.all([loadImage(urlA), loadImage(urlB)]);
    const sa = { width: a.naturalWidth, height: a.naturalHeight };
    if (ratioDiffers(sa, { width: b.naturalWidth, height: b.naturalHeight })) return "DIFFERENT";
    const h = Math.max(1, Math.round((COMPARE_WIDTH * sa.height) / sa.width));
    const diff = worstCellDiff(toPixels(a, COMPARE_WIDTH, h), toPixels(b, COMPARE_WIDTH, h));
    return diff > MAX_DIFF_IN_CELL ? "DIFFERENT" : "SAME";
  } catch {
    return "UNKNOWN";
  }
}
