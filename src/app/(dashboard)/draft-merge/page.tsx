// src/app/(dashboard)/draft-merge/page.tsx
"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { checkIsSuperAdmin } from "@/lib/superAdminCheck";
import DraftMergePreview from "./_components/DraftMergePreview";

export default function DraftMergePage() {
  const router = useRouter();
  const [allowed, setAllowed] = useState(false);

  useEffect(() => {
    let alive = true;
    checkIsSuperAdmin().then((ok) => {
      if (!alive) return;
      if (ok) setAllowed(true);
      else {
        alert("⛔ MAX·PRO 합치기 미리보기는 최고관리자 전용 메뉴입니다.");
        router.replace("/home");
      }
    });
    return () => {
      alive = false;
    };
  }, [router]);

  if (!allowed) return <div className="p-8 text-sm font-bold text-slate-400">권한을 확인하고 있습니다…</div>;
  // 대시보드 본문은 넘치는 내용을 잘라내므로 페이지가 직접 스크롤 영역을 만듭니다
  return (
    <div className="flex-1 min-h-0 w-full overflow-y-auto custom-scroll">
      <DraftMergePreview />
    </div>
  );
}
