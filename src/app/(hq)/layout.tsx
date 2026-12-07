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
  manifest: "/manifest-teamflow-v2.json?v=2026120703",
  icons: {
    icon: [
      {
        url: "/favicon-teamflow-v2.svg?v=2026120703",
        type: "image/svg+xml",
      },
      {
        url: "/icon-teamflow-192-v2.png?v=2026120703",
        type: "image/png",
        sizes: "192x192",
      },
      {
        url: "/icon-teamflow-512-v3.png?v=2026120703",
        type: "image/png",
        sizes: "512x512",
      },
      { url: "/favicon-teamflow-v2.ico?v=2026120703", sizes: "any" },
    ],
    shortcut: "/favicon-teamflow-v2.ico?v=2026120703",
    apple: [
      {
        url: "/apple-icon-teamflow-v2.png?v=2026120703",
        sizes: "180x180",
        type: "image/png",
      },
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
