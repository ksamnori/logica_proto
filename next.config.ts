import type { NextConfig } from "next";
import { ensureCleanSupabaseServerEnv } from "./src/lib/supabaseEnvSanitizer";

ensureCleanSupabaseServerEnv();

const nextConfig: NextConfig = {
  // 🌟 개발 환경에서 127.0.0.1, 0.0.0.0 로컬 HMR 차단 해제 (Puppeteer PDF 생성용)
  allowedDevOrigins: [
    "127.0.0.1",
    "127.0.0.1:3000",
    "192.168.0.112",
    "0.0.0.0",
    "0.0.0.0:3000",
    "localhost",
    "localhost:3000"
  ],

  // 🌟 1. Server Actions 용량 제한 해제 (experimental 안쪽으로 원상 복구)
  experimental: {
    serverActions: {
      allowedOrigins: ["192.168.0.112", "192.168.1.2"],
      bodySizeLimit: "10mb", // 🌟 이미지 업로드 용량을 10MB로 넉넉하게 늘려줍니다.
    },
    // 🌟 구글 드라이브(L:\) 가상 드라이브에서 대용량(.sst 수백 MB) Turbopack 캐시 mmap 메모리 부족 방지
    turbopackFileSystemCacheForDev: false,
    webpackMemoryOptimizations: true,
    preloadEntriesOnStart: false,
  },

  // 🌟 2. Turbopack/Next.js 번들링 모듈 누락 방지
  serverExternalPackages: ["@sparticuz/chromium-min", "puppeteer-core"],

  // 🌟 3. 파비콘·매니페스트 변경 시 CDN/브라우저 구버전 캐시 고착 방지
  async headers() {
    const noStaleHeaders = [
      { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
    ];
    return [
      "/favicon-hq.ico",
      "/favicon-hq.png",
      "/favicon-hq.svg",
      "/icon-hq-512.png",
      "/apple-touch-icon-hq.png",
      "/manifest-hq.json",
      "/favicon-teamflow-v2.ico",
      "/favicon-teamflow-v2.svg",
      "/icon-teamflow-192-v2.png",
      "/icon-teamflow-512-v2.png",
      "/icon-teamflow-maskable-512-v2.png",
      "/icon-teamflow-512-v3.png",
      "/icon-teamflow-maskable-512-v3.png",
      "/badge-teamflow-mono-v1.png",
      "/sw-messenger.js",
      "/apple-icon-teamflow-v2.png",
      "/manifest-teamflow-v2.json",
    ].map((source) => ({ source, headers: noStaleHeaders }));
  },
};

export default nextConfig;