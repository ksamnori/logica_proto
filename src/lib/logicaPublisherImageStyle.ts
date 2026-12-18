// src/lib/logicaPublisherImageStyle.ts
// 로지카(LOGICA PRO · MAX) 본교재 표준 이미지 스타일 토큰, 나눔스퀘어(NanumSquare) 웹폰트 Base64 임베딩,
// SVG 타이포그래피·색상 정규화 및 AI 플랫 삽화 + 나눔스퀘어 SVG 하이브리드 합성 공용 모듈

export type LogicaImageStyleMode = "auto" | "vector" | "hybrid_illustration";

export const LOGICA_NANUM_FONT_FAMILY = "'NanumSquare', '나눔스퀘어', sans-serif";

const NANUM_SQUARE_CDN_BASE = "https://cdn.jsdelivr.net/gh/moonspam/NanumSquare@2.0";

const NANUM_SQUARE_WOFF2_SOURCES: Array<{ weight: number; url: string }> = [
  { weight: 400, url: `${NANUM_SQUARE_CDN_BASE}/NanumSquareR.woff2` },
  { weight: 700, url: `${NANUM_SQUARE_CDN_BASE}/NanumSquareB.woff2` },
  { weight: 800, url: `${NANUM_SQUARE_CDN_BASE}/NanumSquareEB.woff2` },
];

/**
 * 300DPI 로지카 본교재(PRO · MAX) 수록 원본 이미지 40건 실측 추출 디자인 토큰
 */
export const LOGICA_PUBLISHER_TOKENS = {
  // 잉크 · 외곽선 · 중립 그레이
  inkPrimary: "#231F20", // 도형 변, 수직선, 꼭짓점 기호, 기본 숫자·단위 먹색 (순수 #000000 지양)
  inkSecondary: "#2B2829",
  illustContour: "#474647", // 캐릭터·사물 일러스트 균일 라운드 펜선
  speechBubbleStroke: "#393738", // 말풍선 외곽선
  blankBoxStroke: "#98989A", // 정답 입력 빈칸(□) 둥근 사각형 테두리
  helperGray: "#79797A", // 보조 점선 · 눈금 보조선
  // 표 · 도형 파스텔 채움
  tableGridBlue: "#78B7E4", // 표 격자 및 외곽 프레임 선
  tableHeaderSky: "#C7E9FB", // 표 상단/좌측 헤더 기본 배경 (1순위)
  tableCellSkySoft: "#E6F5FD", // 표 내부 강조 셀 / 연하늘 도형 채움
  tableHeaderAlt: "#B4D5E9",
  pastelLavender: "#EDEAF3", // 보조 도형 채움 (연보라)
  pastelCream: "#FFF1DF", // 보조 도형 채움 (크림 피치)
  pastelApricot: "#FEDCB6", // 보조 도형 채움 (살구)
  pastelRose: "#FBE4E7", // 보조 도형 채움 (연분홍)
  // 강조 포인트 & 텍스트 액센트
  accentAngleMagenta: "#B11746", // 각도 표시 호(Arc) 및 핵심 강조선
  accentCoral: "#E67770",
  accentAmber: "#FBAD2E",
  accentLime: "#98C13C",
  headingNavy: "#262262", // 표/도식 상단 소제목 네이비
  sundayRed: "#D92B2B",
  saturdayBlue: "#0077C0",
  // 캐릭터 · 소품 플랫 셀 채색 보조톤
  skinPeachLight: "#F7CBB2",
  skinPeachWarm: "#F2AF7A",
  propBrown: "#955A2D",
  propDarkBrown: "#7E481E",
} as const;

let cachedEmbeddedNanumCssPromise: Promise<string> | null = null;

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(buffer).toString("base64");
  }
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...Array.from(slice));
  }
  return btoa(binary);
}

/**
 * NanumSquare (400 / 700 / 800) .woff2 파일을 최초 1회 다운로드하여
 * 단독 <svg> -> <canvas> PNG 변환 시에도 100% 나눔스퀘어로 렌더링되도록 Base64 @font-face CSS를 반환합니다.
 */
export async function getEmbeddedNanumSquareFontCss(): Promise<string> {
  if (cachedEmbeddedNanumCssPromise) {
    return cachedEmbeddedNanumCssPromise;
  }

  cachedEmbeddedNanumCssPromise = (async () => {
    try {
      const rules = await Promise.all(
        NANUM_SQUARE_WOFF2_SOURCES.map(async ({ weight, url }) => {
          const res = await fetch(url, { cache: "force-cache" });
          if (!res.ok) return "";
          const buf = await res.arrayBuffer();
          const b64 = arrayBufferToBase64(buf);
          return [
            `@font-face { font-family: 'NanumSquare'; font-style: normal; font-weight: ${weight}; src: url("data:font/woff2;base64,${b64}") format("woff2"); }`,
            `@font-face { font-family: '나눔스퀘어'; font-style: normal; font-weight: ${weight}; src: url("data:font/woff2;base64,${b64}") format("woff2"); }`,
          ].join("\n");
        })
      );
      const joined = rules.filter(Boolean).join("\n");
      if (!joined) {
        cachedEmbeddedNanumCssPromise = null;
      }
      return joined;
    } catch {
      cachedEmbeddedNanumCssPromise = null;
      return "";
    }
  })();

  return cachedEmbeddedNanumCssPromise;
}

/**
 * AI가 생성하거나 사용자가 편집한 SVG 코드의 폰트를 나눔스퀘어(NanumSquare) 최우선으로 고정하고,
 * 순수 검정(#000000)을 로지카 본교재 인쇄 먹색(#231F20)으로 정규화합니다.
 */
export function normalizeLogicaSvgTypographyAndStyle(svgRaw: string): string {
  if (!svgRaw || typeof svgRaw !== "string" || !svgRaw.includes("<svg")) {
    return svgRaw || "";
  }

  let svg = svgRaw.trim();
  const svgMatch = svg.match(/<svg[\s\S]*<\/svg>/i);
  if (svgMatch) {
    svg = svgMatch[0];
  }

  // 루트 <svg> 네임스페이스 및 기본 font-family 보강
  svg = svg.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
    let nextAttrs = attrs || "";
    if (!/\bxmlns\s*=/i.test(nextAttrs)) {
      nextAttrs += ' xmlns="http://www.w3.org/2000/svg"';
    }
    if (!/\bxmlns:xlink\s*=/i.test(nextAttrs)) {
      nextAttrs += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
    }
    if (/\bfont-family\s*=/i.test(nextAttrs)) {
      nextAttrs = nextAttrs.replace(
        /\bfont-family\s*=\s*(?:"[^"]*"|'[^']*')/gi,
        `font-family="${LOGICA_NANUM_FONT_FAMILY}"`
      );
    } else {
      nextAttrs += ` font-family="${LOGICA_NANUM_FONT_FAMILY}"`;
    }
    return `<svg${nextAttrs}>`;
  });

  // 내부 요소들의 font-family 속성 및 인라인 style 내 font-family를 모두 나눔스퀘어 1순위로 치환
  svg = svg.replace(
    /\bfont-family\s*=\s*(?:"[^"]*"|'[^']*')/gi,
    `font-family="${LOGICA_NANUM_FONT_FAMILY}"`
  );
  svg = svg.replace(
    /font-family\s*:\s*[^;"']+/gi,
    `font-family: ${LOGICA_NANUM_FONT_FAMILY}`
  );

  // 순수 검정(#000, #000000, black)을 로지카 본교재 먹색(#231F20)으로 부드럽게 정규화
  svg = svg.replace(
    /\b(stroke|fill)\s*=\s*["'](?:#000000|#000|black|rgb\(\s*0\s*,\s*0\s*,\s*0\s*\))["']/gi,
    `$1="${LOGICA_PUBLISHER_TOKENS.inkPrimary}"`
  );

  // 기존 스타일 태그 중복 방지 후 나눔스퀘어 강제 스타일 및 흰색 배경 보장
  svg = svg.replace(
    /<style[^>]*data-logica-publisher-style=["']1["'][^>]*>[\s\S]*?<\/style>/gi,
    ""
  );

  const styleBlock = `<style data-logica-publisher-style="1">
    svg, text, tspan {
      font-family: 'NanumSquare', '나눔스퀘어', sans-serif !important;
      font-synthesis: weight;
    }
  </style>`;

  const hasWhiteBgRect =
    /<rect\b[^>]*width=["'](?:100%|800)["'][^>]*fill=["'](?:#fff|#ffffff|white)["']/i.test(
      svg
    );

  svg = svg.replace(/<svg\b[^>]*>/i, (openTag) => {
    const bgRect = hasWhiteBgRect
      ? ""
      : '<rect data-logica-bg="1" width="100%" height="100%" fill="#FFFFFF" />';
    return `${openTag}${styleBlock}${bgRect}`;
  });

  return svg;
}

/**
 * PNG 래스터화 직전 SVG 내부 <defs>에 나눔스퀘어 Base64 @font-face를 인라인 주입합니다.
 * (DB나 에디터 상태에는 용량이 큰 Base64 폰트를 남기지 않고, 캔버스 렌더링 시점에만 주입합니다.)
 */
export async function embedNanumSquareFontsIntoSvg(svgRaw: string): Promise<string> {
  const normalized = normalizeLogicaSvgTypographyAndStyle(svgRaw);
  if (!normalized || !normalized.includes("<svg")) return normalized;

  const fontCss = await getEmbeddedNanumSquareFontCss();
  if (!fontCss) return normalized;

  const withoutOldFont = normalized.replace(
    /<defs[^>]*data-logica-font-defs=["']1["'][^>]*>[\s\S]*?<\/defs>/gi,
    ""
  );

  const fontDefs = `<defs data-logica-font-defs="1"><style type="text/css">\n${fontCss}\n</style></defs>`;
  return withoutOldFont.replace(/<svg\b[^>]*>/i, (openTag) => `${openTag}${fontDefs}`);
}

export interface HybridSlotRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function parseSvgViewBox(svg: string): { w: number; h: number } {
  const vbMatch = svg.match(
    /viewBox=["']\s*([-\d.]+)\s+([-\d.]+)\s+([\d.]+)\s+([\d.]+)\s*["']/i
  );
  if (vbMatch) {
    const w = parseFloat(vbMatch[3]);
    const h = parseFloat(vbMatch[4]);
    if (w > 0 && h > 0) return { w, h };
  }
  return { w: 800, h: 380 };
}

function resolveDefaultSlotByLayout(
  layout: string | undefined,
  vbW: number,
  vbH: number
): HybridSlotRect {
  const norm = String(layout || "center").trim().toLowerCase();
  if (norm === "right") {
    return {
      x: Math.round(vbW * 0.62),
      y: Math.round(vbH * 0.06),
      width: Math.round(vbW * 0.35),
      height: Math.round(vbH * 0.88),
    };
  }
  if (norm === "left") {
    return {
      x: Math.round(vbW * 0.03),
      y: Math.round(vbH * 0.06),
      width: Math.round(vbW * 0.35),
      height: Math.round(vbH * 0.88),
    };
  }
  if (norm === "top") {
    return {
      x: Math.round(vbW * 0.14),
      y: Math.round(vbH * 0.04),
      width: Math.round(vbW * 0.72),
      height: Math.round(vbH * 0.60),
    };
  }
  // center / solo illustration
  return {
    x: Math.round(vbW * 0.12),
    y: Math.round(vbH * 0.05),
    width: Math.round(vbW * 0.76),
    height: Math.round(vbH * 0.90),
  };
}

/**
 * 글자 없는 로지카 화풍 AI 플랫 일러스트(PNG Data URL)와
 * 나눔스퀘어 벡터 오버레이 SVG(말풍선·라벨·수치·빈칸 □)를 단일 <svg>로 정밀 합성합니다.
 */
export function composeHybridIllustrationSvg(params: {
  baseSvgCode?: string | null;
  illustrationDataUrl: string;
  illustrationLayout?: string | null;
}): string {
  const { baseSvgCode, illustrationDataUrl, illustrationLayout } = params;
  if (!illustrationDataUrl) {
    return normalizeLogicaSvgTypographyAndStyle(baseSvgCode || "");
  }

  // 오버레이 SVG가 아예 없거나 비어 있으면 깔끔한 단독 삽화 SVG 래퍼 생성
  if (!baseSvgCode || !baseSvgCode.includes("<svg")) {
    const soloSvg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 800 380" width="100%" height="100%" font-family="${LOGICA_NANUM_FONT_FAMILY}">
      <rect data-logica-bg="1" width="100%" height="100%" fill="#FFFFFF" />
      <image data-logica-hybrid-illust="1" x="80" y="14" width="640" height="352" preserveAspectRatio="xMidYMid meet" href="${illustrationDataUrl}" xlink:href="${illustrationDataUrl}" />
    </svg>`;
    return normalizeLogicaSvgTypographyAndStyle(soloSvg);
  }

  let svg = normalizeLogicaSvgTypographyAndStyle(baseSvgCode);
  const { w: vbW, h: vbH } = parseSvgViewBox(svg);

  // 기존 합성 이미지 및 폴백 벡터 일러스트 그룹 제거
  svg = svg.replace(/<image\b[^>]*data-logica-hybrid-illust=["']1["'][^>]*\/?>/gi, "");
  svg = svg.replace(
    /<g\b[^>]*id=["']logica-illust-fallback["'][^>]*>[\s\S]*?<\/g>/gi,
    ""
  );

  // 1순위: <rect id="logica-illust-slot" x="..." y="..." width="..." height="..." /> 슬롯 좌표 추출
  let slot: HybridSlotRect | null = null;
  const slotRegex =
    /<rect\b[^>]*id=["']logica-illust-slot["'][^>]*\/?>(?:<\/rect>)?/i;
  const slotMatch = svg.match(slotRegex);

  if (slotMatch) {
    const tag = slotMatch[0];
    const readAttr = (name: string): number | null => {
      const m = tag.match(new RegExp(`\\b${name}=["']([\\d.]+)["']`, "i"));
      return m ? parseFloat(m[1]) : null;
    };
    const sx = readAttr("x");
    const sy = readAttr("y");
    const sw = readAttr("width");
    const sh = readAttr("height");
    if (
      sx !== null &&
      sy !== null &&
      sw !== null &&
      sh !== null &&
      sw > 20 &&
      sh > 20
    ) {
      slot = { x: sx, y: sy, width: sw, height: sh };
    }
  }

  if (!slot) {
    slot = resolveDefaultSlotByLayout(illustrationLayout || "center", vbW, vbH);
  }

  const imageTag = `<image data-logica-hybrid-illust="1" x="${slot.x}" y="${slot.y}" width="${slot.width}" height="${slot.height}" preserveAspectRatio="xMidYMid meet" href="${illustrationDataUrl}" xlink:href="${illustrationDataUrl}" />`;

  if (slotMatch) {
    // 슬롯 태그 위치에 그대로 삽입하되, 재합성을 위해 투명 슬롯 메타 rect도 유지
    const hiddenSlotRect = `<rect id="logica-illust-slot" x="${slot.x}" y="${slot.y}" width="${slot.width}" height="${slot.height}" fill="none" stroke="none" />`;
    svg = svg.replace(slotRegex, `${hiddenSlotRect}${imageTag}`);
  } else {
    // 배경 rect 바로 뒤(텍스트/말풍선 레이어 아래)에 삽입하여 글자가 가려지지 않게 함
    if (/<rect\b[^>]*data-logica-bg=["']1["'][^>]*\/?>/i.test(svg)) {
      svg = svg.replace(
        /(<rect\b[^>]*data-logica-bg=["']1["'][^>]*\/?>)/i,
        `$1${imageTag}`
      );
    } else {
      svg = svg.replace(/(<svg\b[^>]*>)/i, `$1${imageTag}`);
    }
  }

  return normalizeLogicaSvgTypographyAndStyle(svg);
}

/**
 * 브라우저 환경에서 나눔스퀘어 웹폰트가 인라인 임베딩된 SVG를
 * 300DPI급(기본 3배수) 고해상도 PNG Blob & DataURL로 렌더링합니다.
 */
export async function renderLogicaSvgToPngData(
  svgRaw: string,
  scale: number = 3
): Promise<{ blob: Blob | null; dataUrl: string } | null> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return null;
  }
  if (!svgRaw || typeof svgRaw !== "string" || !svgRaw.includes("<svg")) {
    return null;
  }

  const embeddedSvg = await embedNanumSquareFontsIntoSvg(svgRaw);
  const { w: baseW, h: baseH } = parseSvgViewBox(embeddedSvg);

  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(baseW * scale));
  canvas.height = Math.max(1, Math.round(baseH * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  const svgBlob = new Blob([embeddedSvg], {
    type: "image/svg+xml;charset=utf-8",
  });
  const blobUrl = URL.createObjectURL(svgBlob);

  try {
    const rendered = await new Promise<{ blob: Blob | null; dataUrl: string }>(
      (resolve) => {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = async () => {
          try {
            if (typeof img.decode === "function") {
              await img.decode().catch(() => {});
            }
          } catch {}
          // 임베딩된 CJK woff2 글리프가 SVG 뷰포트에 완전히 래스터화되도록 짧은 프레임 대기
          await new Promise((r) => setTimeout(r, 35));
          ctx.fillStyle = "#FFFFFF";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const dUrl = canvas.toDataURL("image/png", 1.0);
          canvas.toBlob(
            (b) => resolve({ blob: b, dataUrl: dUrl }),
            "image/png",
            1.0
          );
        };
        img.onerror = () => {
          resolve({ blob: null, dataUrl: "" });
        };
        img.src = blobUrl;
      }
    );

    if (!rendered.dataUrl && !rendered.blob) return null;
    return rendered;
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

/**
 * /api/gemini-twin 프롬프트용 로지카 본교재 표준 SVG & 하이브리드 삽화 스타일 지침 빌더
 * (이미지 없는 문항에서는 호출하지 않아 추가 토큰 0 보장)
 */
export function buildLogicaSvgStyleInstructions(params: {
  hasProblemImage: boolean;
  hasAnswerImage: boolean;
  imageStyleMode: LogicaImageStyleMode;
}): string {
  const { hasProblemImage, hasAnswerImage, imageStyleMode } = params;
  if (!hasProblemImage) {
    return `- 원본 이미지가 없으므로 \`svg_code\`, \`answer_svg_code\`, \`illustration_prompt\`는 모두 빈 문자열("")로 두고 \`visual_mode\`는 "vector_diagram"으로 설정하십시오.`;
  }

  const hybridGuide =
    imageStyleMode === "vector"
      ? `- 현재 모드는 [순수 벡터 도식 모드]입니다. \`visual_mode\`는 반드시 "vector_diagram"으로 두고 \`illustration_prompt\`는 ""로 비우며, 도형·표·소품·간단 캐릭터까지 모두 플랫 2D SVG 벡터로 직접 그리십시오.`
      : imageStyleMode === "hybrid_illustration"
      ? `- 현재 모드는 [출판사 삽화 하이브리드 모드]입니다. 원본에 인물·동물·사물·장면이 조금이라도 포함되면 \`visual_mode\`를 "hybrid_illustration"으로 설정하고 아래 5번 하이브리드 슬롯 규칙에 따라 \`illustration_prompt\`와 \`svg_code\`(텍스트·말풍선·슬롯 레이어)를 함께 작성하십시오.`
      : `- [자동 판별 규칙]:
         * 도형·각도·모눈·수직선·표·달력·그래프·카드·주사위·쌓기나무 등 기하/도식 위주 문항이면 \`visual_mode\`="vector_diagram", \`illustration_prompt\`=""로 설정하고 SVG만으로 완결하십시오.
         * 인물 캐릭터·동물·복잡한 실생활 사물/풍경 삽화가 핵심인 문항이면 \`visual_mode\`="hybrid_illustration"으로 설정하고 아래 5번 규칙에 따라 \`illustration_prompt\`와 \`svg_code\`를 작성하십시오.`;

  return `
      [🎨 로지카(LOGICA PRO·MAX) 본교재 표준 디자인 & 나눔스퀘어 SVG 조판 규격 (필수)]
      첨부된 원본 이미지를 정밀 분석하여 '쌍둥이'와 '유사' 각각의 변형 조건·수치에 100% 일치하는 새 \`svg_code\`를 작성하십시오.
      1. 타이포그래피 & 루트 규칙:
         - \`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 360" width="100%" height="100%" font-family="'NanumSquare', '나눔스퀘어', sans-serif">\` 및 첫 줄 \`<rect width="100%" height="100%" fill="#FFFFFF" />\` 필수.
         - 모든 \`<text>\`는 \`font-family="'NanumSquare', '나눔스퀘어', sans-serif"\` 및 기본 먹색 \`fill="#231F20"\`을 사용하십시오(순수 검정 #000000 금지). 소제목은 네이비 \`#262262\`(font-weight="700")를 쓰십시오.
      2. 로지카 본교재 표준 색상 팔레트 (임의 원색 금지, 아래 지정 HEX만 사용):
         - 기본 먹색(도형 변·수직선·기호): \`#231F20\` | 보조 점선/눈금: \`#79797A\` | 빈칸(□) 테두리: \`#98989A\`(채움 \`#FFFFFF\`, \`rx="8"\`, \`stroke-width="1.4"\`)
         - 표·달력: 격자선 \`#78B7E4\`(\`stroke-width="1.5"\`), 헤더 배경 \`#C7E9FB\`, 강조 셀 배경 \`#E6F5FD\`, 보조 헤더 \`#B4D5E9\`
         - 도형·모눈 파스텔 채움: 연하늘 \`#E6F5FD\`(또는 \`#C7E9FB\`), 연보라 \`#EDEAF3\`, 크림피치 \`#FFF1DF\`, 살구 \`#FEDCB6\`, 연분홍 \`#FBE4E7\`
         - 각도 호(Arc)·핵심 포인트 강조선: 마젠타 \`#B11746\`(\`stroke-width="1.4"\`), 보조 코랄 \`#E67770\`, 앰버 \`#FBAD2E\`, 올리브 \`#98C13C\`
      3. 로지카 본교재 선 두께 규격 (viewBox 가로 800 기준):
         - 수직선 주축·굵은 기준선: \`stroke="#231F20" stroke-width="2.4"\`
         - 일반 도형 변·표 격자: \`stroke-width="1.5"\` | 직각 기호(∟)·각도 호: \`stroke-width="1.4"\`
         - 보조 점선·지시 화살표·말풍선 테두리(\`#393738\`): \`stroke-width="1.1"\` (점선은 \`stroke-dasharray="4,2.5"\`)
         - 사물·소품·캐릭터 플랫 벡터 외곽선: 그라데이션·그림자 없는 100% 플랫 셀 채색 + \`stroke="#474647" stroke-width="3.0" stroke-linecap="round" stroke-linejoin="round"\`
      4. ⚠️ 수학적 무결성 검증: 도형 꼭짓점 좌표·모눈 넓이·각도 크기·표/그래프 눈금 위치가 변형된 문제의 \`answer\` 및 해설 수치와 오차 없이 100% 일치해야 합니다.
      5. 캐릭터·사물 일러스트 하이브리드 규칙:
         ${hybridGuide}
         - \`visual_mode\`가 "hybrid_illustration"일 때:
           a) \`svg_code\`에는 말풍선(\`rx="20" fill="#FFFFFF" stroke="#393738" stroke-width="1.1"\` + 꼬리표), 나눔스퀘어 한글/숫자 텍스트, 빈칸 박스(□), 수직선/보조 도식을 깔끔하게 배치하고, AI 삽화가 들어갈 빈 영역을 \`<rect id="logica-illust-slot" x="..." y="..." width="..." height="..." fill="none" stroke="none" />\`로 텍스트와 절대 겹치지 않게 지정하십시오(말풍선+우측 캐릭터면 \`illustration_layout\`="right", 단독 삽화면 "center" 등).
           b) 또한 이미지 생성 폴백 대비용으로 같은 위치에 \`<g id="logica-illust-fallback">...</g>\`로 간단한 플랫 벡터 그림도 함께 넣어 두십시오(삽화 합성 성공 시 자동 교체됨).
           c) \`illustration_prompt\`에는 삽화 영역에 그릴 **글자·숫자·말풍선이 일절 없는** 순수 캐릭터/사물 장면 묘사를 영문(또는 국영문)으로 구체적으로 적으십시오.
      ${
        hasAnswerImage
          ? `6. 정답/해설 이미지(\`answer_svg_code\`): 원본에 정답 이미지가 있으므로 \`svg_code\` 위에 정답 분할선/보조선(\`stroke="#B11746" stroke-width="3.0"\`)을 표시한 완전한 \`<svg>\`를 작성하십시오.`
          : `- 원본에 정답 이미지가 없으므로 \`answer_svg_code\`는 ""로 두십시오.`
      }`;
}

/**
 * Gemini Image 모델(gemini-3.1-flash-image 등)에 전달할 로지카 출판사 플랫 2D 화풍 전용 프롬프트 빌더
 */
export function buildLogicaFlatIllustrationPrompt(params: {
  illustrationPrompt: string;
  questionContext?: string;
}): string {
  return [
    "Create a clean Korean elementary thinking-math textbook illustration in the exact 'LOGICA PRO/MAX' publisher house style (match the line weight and flat coloring feel of the attached reference image if provided, while depicting ONLY the new subject below).",
    `Subject to draw: ${params.illustrationPrompt.trim()}`,
    "Mandatory Art Style & Color Palette Rules:",
    "- Pure solid white background (#FFFFFF) edge-to-edge, isolated clean spot illustration, generous clean margin.",
    "- Flat 2D vector cel-shaded textbook illustration ONLY: NO gradients, NO 3D rendering, NO drop shadows, NO watercolor/sketch texture, NO photorealism.",
    "- Outlines: smooth uniform-width dark charcoal rounded line art (#474647) with rounded caps and joins.",
    "- Color palette: soft flat textbook colors — warm peach skin (#F7CBB2, #F2AF7A), sky blue (#C7E9FB, #78B7E4), soft lavender (#EDEAF3), warm cream/apricot (#FFF1DF, #FEDCB6), coral accent (#E67770), olive green (#98C13C), warm brown (#955A2D), white (#FFFFFF).",
    "- STRICTLY NO TEXT WHATSOEVER: Do NOT draw any Korean characters, English letters, numbers, digits, math symbols, speech bubbles, callout boxes, labels, or outer frames inside the image.",
  ].join("\n");
}
