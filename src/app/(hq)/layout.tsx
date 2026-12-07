// src/app/(hq)/layout.tsx
import React from "react";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { HqHostProvider } from "@/lib/hq/hqRoutes";
import { isHqSubdomainHost } from "@/lib/hq/hqRouteUtils";

export const metadata: Metadata = {
  title: {
    template: "%s | 팀플로우",
    default: "팀플로우 | 기업 통합 그룹웨어 · HR",
  },
  description: "인사 · 근태 · 전자결재 · 정산 · 협업 통합 그룹웨어 시스템",
  manifest: "/manifest-hq.json",
  icons: {
    icon: [
      { url: "/favicon-hq.svg", type: "image/svg+xml" },
      { url: "/favicon-hq.png", type: "image/png", sizes: "192x192" },
      { url: "/icon-hq-512.png", type: "image/png", sizes: "512x512" },
      { url: "/favicon-hq.ico", sizes: "any" },
    ],
    shortcut: "/favicon-hq.ico",
    apple: [
      { url: "/apple-touch-icon-hq.png", sizes: "180x180", type: "image/png" },
    ],
  },
};

export default async function HqRouteGroupLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const hdrs = await headers();
  const host = hdrs.get("x-forwarded-host") || hdrs.get("host") || "";
  const isSubdomain = isHqSubdomainHost(host);

  return <HqHostProvider isSubdomain={isSubdomain}>{children}</HqHostProvider>;
}
