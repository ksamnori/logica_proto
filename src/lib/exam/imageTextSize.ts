// 문제 이미지 속 글자 크기를 재서, 본문에 비해 글자가 지나치게 큰 이미지만 골라 줄인다

const ANALYZE_WIDTH = 640;
const LOAD_TIMEOUT_MS = 8000;
/** 그림 속 숫자 높이가 본문 글자 크기의 이 배수를 넘으면 줄인다 (본문 숫자 높이는 글자 크기의 약 0.72배) */
const MAX_GLYPH_PER_FONT = 1.25;
/** 글자 기준으로 줄여도 이 너비보다 작아지지는 않게 한다 */
const MIN_CAP_WIDTH = 160;

interface Blob {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  n: number;
  /** 테두리 픽셀 수 */
  edge: number;
}
const bw = (b: Blob) => b.x1 - b.x0 + 1;
const bh = (b: Blob) => b.y1 - b.y0 + 1;

/** 어두운 픽셀 덩어리(획)를 찾는다 */
function findDarkBlobs(rgba: ArrayLike<number>, w: number, h: number): Blob[] {
  const dark = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    const lum = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    if (rgba[p + 3] > 128 && lum < 115) dark[i] = 1;
  }
  const isDark = dark.slice();
  const blobs: Blob[] = [];
  const stack: number[] = [];
  for (let s = 0; s < w * h; s++) {
    if (!dark[s]) continue;
    dark[s] = 0;
    stack.push(s);
    const b: Blob = { x0: w, y0: h, x1: 0, y1: 0, n: 0, edge: 0 };
    while (stack.length) {
      const i = stack.pop() as number;
      const x = i % w;
      const y = (i - x) / w;
      b.n++;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || !isDark[i - 1] || !isDark[i + 1] || !isDark[i - w] || !isDark[i + w]) b.edge++;
      if (x < b.x0) b.x0 = x;
      if (x > b.x1) b.x1 = x;
      if (y < b.y0) b.y0 = y;
      if (y > b.y1) b.y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const j = ny * w + nx;
          if (dark[j]) {
            dark[j] = 0;
            stack.push(j);
          }
        }
      }
    }
    if (b.n >= 6) blobs.push(b);
  }
  return blobs;
}

/** 한글 자모처럼 가까이 붙은 획을 한 글자로 묶는다 (세로로 긴 분수·세로셈은 묶지 않음) */
function mergeStrokes(blobs: Blob[]): Blob[] {
  const out = blobs.slice();
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = 0; i < out.length && !changed; i++) {
      for (let j = i + 1; j < out.length; j++) {
        const a = out[i];
        const b = out[j];
        const u: Blob = {
          x0: Math.min(a.x0, b.x0),
          y0: Math.min(a.y0, b.y0),
          x1: Math.max(a.x1, b.x1),
          y1: Math.max(a.y1, b.y1),
          n: a.n + b.n,
          edge: a.edge + b.edge,
        };
        const gapX = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1);
        const gapY = Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1);
        const limit = 0.16 * bh(u);
        if (gapX > limit || gapY > limit || bh(u) > 1.35 * bw(u) || bw(u) > 1.35 * bh(u)) continue;
        out[i] = u;
        out.splice(j, 1);
        changed = true;
        break;
      }
    }
  }
  return out;
}

/** 이미지 너비 대비 글자(숫자) 높이. 글자로 볼 만한 것이 없으면 null */
export function measureGlyphRatio(rgba: ArrayLike<number>, w: number, h: number): number | null {
  const blobs = findDarkBlobs(rgba, w, h).filter(
    (b) => bh(b) < h * 0.95 && bw(b) < w * 0.6 && !(bw(b) > 6 * bh(b)) && !(bh(b) > 8 * bw(b))
  );
  if (blobs.length === 0 || blobs.length > 300) return null; // 사진·빽빽한 그림은 건드리지 않음
  const glyphs = mergeStrokes(blobs).filter((b) => {
    const aspect = bw(b) / bh(b);
    const fill = b.n / (bw(b) * bh(b));
    // 속이 빈 칸·도형(획이 가늘다)과 꽉 찬 점·막대는 글자가 아니다
    const isSolidShape = bh(b) >= 24 && (2 * b.n) / b.edge > 0.27 * bh(b); // 획 두께가 글자치고 너무 두꺼움
    return !isSolidShape && bh(b) >= 6 && aspect >= 0.2 && aspect <= 1.6 && fill >= 0.2 && fill <= 0.72;
  });
  // 높이가 비슷한 것끼리 묶어 가장 많은 무리를 글자로 본다
  let best: number[] = [];
  for (const g of glyphs) {
    const group = glyphs.map(bh).filter((v) => v >= bh(g) * 0.87 && v <= bh(g) * 1.15);
    if (group.length > best.length) best = group;
  }
  if (best.length < 2) return null;
  best.sort((a, b) => a - b);
  return best[Math.floor(best.length / 2)] / w;
}

const glyphRatios = new Map<string, number | null>();
const pending = new Map<string, Promise<void>>();

function analyzeUrl(url: string): Promise<void> {
  return new Promise((resolve) => {
    const img = new Image();
    const timer = setTimeout(resolve, LOAD_TIMEOUT_MS);
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const w = Math.min(ANALYZE_WIDTH, img.naturalWidth);
        const h = Math.round((img.naturalHeight * w) / img.naturalWidth);
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (ctx && w > 0 && h > 0 && h <= 4000) {
          ctx.drawImage(img, 0, 0, w, h);
          glyphRatios.set(url, measureGlyphRatio(ctx.getImageData(0, 0, w, h).data, w, h));
        }
      } catch {
        glyphRatios.set(url, null); // 픽셀을 읽을 수 없으면 원래 크기 유지
      }
      finish();
    };
    img.onerror = finish;
    img.src = url;
  });
}

/** 이미지들의 글자 크기를 미리 잰다. 실패한 이미지는 원래 크기로 표시된다 */
export async function preloadGlyphRatios(urls: string[]): Promise<void> {
  const targets = Array.from(new Set(urls)).filter((u) => u && !glyphRatios.has(u));
  await Promise.all(
    targets.map((url) => {
      const running = pending.get(url) ?? analyzeUrl(url).finally(() => pending.delete(url));
      pending.set(url, running);
      return running;
    })
  );
}

export const capWidthForGlyphRatio = (ratio: number, bodyFontPx: number): number =>
  Math.max(MIN_CAP_WIDTH, Math.round((bodyFontPx * MAX_GLYPH_PER_FONT) / ratio));

/** 글자가 과하게 커지지 않는 최대 너비(px). 글자를 찾지 못했거나 아직 재지 않았으면 null */
export function getTextCapWidth(url: string, bodyFontPx: number): number | null {
  const ratio = glyphRatios.get(url);
  return ratio ? capWidthForGlyphRatio(ratio, bodyFontPx) : null;
}
