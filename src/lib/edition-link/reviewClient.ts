// src/lib/edition-link/reviewClient.ts
// 교재 비교 화면들이 함께 쓰는 브라우저 함수

import { supabase } from "@/lib/supabase";

export async function callApi(path: string, init?: RequestInit) {
  try {
    const { data } = await supabase.auth.getSession();
    const res = await fetch(path, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(data.session?.access_token ? { Authorization: `Bearer ${data.session.access_token}` } : {}),
      },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.success) return { ok: false as const, error: String(body.error || `요청 실패 (${res.status})`) };
    return { ok: true as const, body };
  } catch {
    return { ok: false as const, error: "서버에 연결하지 못했습니다." };
  }
}

export function loadMathJax() {
  if (document.getElementById("MathJax-script")) return;
  (window as any).MathJax = {
    tex: { inlineMath: [["$", "$"], ["\\(", "\\)"]], displayMath: [["$$", "$$"], ["\\[", "\\]"]], processEscapes: true },
    chtml: { displayAlign: "left" },
  };
  const script = document.createElement("script");
  script.id = "MathJax-script";
  script.src = "https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js";
  script.async = true;
  document.head.appendChild(script);
}
