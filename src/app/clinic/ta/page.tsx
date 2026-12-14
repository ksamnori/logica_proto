// src/app/clinic/ta/page.tsx
"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { getInstructorPosition, performTaLogout, syncInstructorProfile } from "./taAccess";
import { checkSupervisorAccess } from "@/lib/supervisorAccess";

export default function TaHubPage() {
  const router = useRouter();
  const [taName, setTaName] = useState<string | null>(null);
  const [taPosition, setTaPosition] = useState<string>("");
  const [isInstructorLogin, setIsInstructorLogin] = useState(false);
  const [canAccessSupervisor, setCanAccessSupervisor] = useState(false);
  const [taDashboardEntry, setTaDashboardEntry] = useState<{ path: string; labels: string[] } | null>(null);

  useEffect(() => {
    const instId = localStorage.getItem("logica_instructor_id");
    const instName = localStorage.getItem("logica_instructor_name");
    const role = (localStorage.getItem("logica_instructor_role") || "").toUpperCase();
    const pos = getInstructorPosition();
    const tenantId = localStorage.getItem("logica_tenant_id") || "";

    if (!instId || !instName) {
      alert("로그인이 필요합니다.");
      router.replace("/");
      return;
    }

    setTaName(instName);
    setTaPosition(pos);
    const nonTaInstructor = role !== "TA" && role !== "GUEST";
    setIsInstructorLogin(nonTaInstructor);

    syncInstructorProfile(supabase).then(async (profile) => {
      if (profile.name) setTaName(profile.name);
      const nextPos = profile.position || pos;
      if (profile.position) setTaPosition(profile.position);
      const allowed = await checkSupervisorAccess(supabase, {
        role,
        position: nextPos,
        tenantId,
      });
      setCanAccessSupervisor(allowed);

      if (role === "TA" && tenantId) {
        const { data: permRow } = await supabase
          .from("tenant_role_permissions")
          .select("allowed_menus")
          .eq("tenant_id", tenantId)
          .eq("role_name", "TA")
          .maybeSingle();
        const menus: string[] = Array.isArray(permRow?.allowed_menus) ? permRow!.allowed_menus : [];
        const MENU_LABELS: Record<string, string> = {
          "/learning": "학습관리",
          "/exam-list": "문제지관리",
          "/taxonomy-editor": "문제교정·유사생성",
          "/student": "학생관리",
          "/class": "반관리",
          "/progress": "진도관리",
          "/admission": "진단평가",
        };
        const dashboardMenus = menus.filter(
          (m) =>
            m.startsWith("/") &&
            !["/home", "/ta-tools", "/supervisor", "/manuscript-review", "/board-preview"].includes(m)
        );
        if (dashboardMenus.length > 0) {
          const priority = ["/learning", "/exam-list", "/taxonomy-editor", "/student", "/home"];
          const targetPath = priority.find((p) => dashboardMenus.includes(p)) || dashboardMenus[0];
          const labels = dashboardMenus
            .map((m) => MENU_LABELS[m])
            .filter(Boolean)
            .slice(0, 3);
          setTaDashboardEntry({ path: targetPath, labels });
        }
      }
    });
  }, [router]);

  const handleLogout = async () => {
    await performTaLogout(supabase);
    router.replace("/");
  };

  if (taName === null) return <div className="min-h-screen bg-slate-50" />;

  return (
    <div className="min-h-screen flex items-center justify-center relative bg-slate-50 font-pretendard">
      <div className="bg-white w-full max-w-[500px] rounded-2xl shadow-2xl overflow-hidden flex flex-col z-10 border border-slate-200">
        <div className="bg-brand p-6 text-center relative shrink-0">
          <h2 className="text-xl font-bold text-white tracking-tighter">Logica Clinic TA</h2>
          <p className="text-blue-200 text-sm mt-1.5 font-medium">
            환영합니다, <span className="font-bold text-white">{taName}</span>
            {taPosition ? ` ${taPosition}님` : "님"}
          </p>
        </div>

        <div className="p-6 space-y-3 bg-slate-50">
          <button
            onClick={() => router.push("/clinic/ta/pad")}
            className="w-full flex items-center gap-4 bg-white p-4 rounded-xl border border-slate-200 shadow-sm hover:border-blue-500 hover:shadow-md transition-all group"
          >
            <div className="w-12 h-12 bg-blue-50 rounded-full flex items-center justify-center text-2xl group-hover:bg-blue-600 transition-colors shrink-0">
              <span className="group-hover:text-white transition-colors">🧑‍🏫</span>
            </div>
            <div className="text-left flex-1 min-w-0">
              <h3 className="font-bold text-slate-800 text-[15px] group-hover:text-blue-700 transition-colors truncate">조교 패드 (현장용)</h3>
              <p className="text-[12px] font-bold text-slate-400 mt-1 truncate">클리닉 순회 및 학생 호출 · 힌트 응대</p>
            </div>
            <span className="text-slate-300 group-hover:text-blue-600 font-bold transition-colors">➔</span>
          </button>

          <button
            onClick={() => router.push("/clinic/ta/grading")}
            className="w-full flex items-center gap-4 bg-white p-4 rounded-xl border border-slate-200 shadow-sm hover:border-emerald-500 hover:shadow-md transition-all group"
          >
            <div className="w-12 h-12 bg-emerald-50 rounded-full flex items-center justify-center text-2xl group-hover:bg-emerald-500 transition-colors shrink-0">
              <span className="group-hover:text-white transition-colors">📝</span>
            </div>
            <div className="text-left flex-1 min-w-0">
              <h3 className="font-bold text-slate-800 text-[15px] group-hover:text-emerald-700 transition-colors truncate">조교 채점 (데스크용)</h3>
              <p className="text-[12px] font-bold text-slate-400 mt-1 truncate">제출된 시험지 및 과제 수동 집중 채점</p>
            </div>
            <span className="text-slate-300 group-hover:text-emerald-600 font-bold transition-colors">➔</span>
          </button>

          {canAccessSupervisor && (
            <button
              onClick={() => router.push("/supervisor")}
              className="w-full flex items-center gap-4 bg-white p-4 rounded-xl border border-slate-200 shadow-sm hover:border-sky-500 hover:shadow-md transition-all group"
            >
              <div className="w-12 h-12 bg-sky-50 rounded-full flex items-center justify-center text-2xl group-hover:bg-sky-600 transition-colors shrink-0">
                <span className="group-hover:text-white transition-colors">📡</span>
              </div>
              <div className="text-left flex-1 min-w-0">
                <h3 className="font-bold text-slate-800 text-[15px] group-hover:text-sky-700 transition-colors truncate">클리닉 관제탑</h3>
                <p className="text-[12px] font-bold text-slate-400 mt-1 truncate">전체 좌석 현황 모니터링 및 출결·채점 검수</p>
              </div>
              <span className="text-slate-300 group-hover:text-sky-600 font-bold transition-colors">➔</span>
            </button>
          )}

          {!isInstructorLogin && taDashboardEntry && (
            <button
              onClick={() => router.push(taDashboardEntry.path)}
              className="w-full flex items-center gap-4 bg-white p-4 rounded-xl border border-slate-200 shadow-sm hover:border-indigo-500 hover:shadow-md transition-all group mt-2"
            >
              <div className="w-12 h-12 bg-indigo-50 rounded-full flex items-center justify-center text-2xl group-hover:bg-indigo-500 transition-colors shrink-0">
                <span className="group-hover:text-white transition-colors">📚</span>
              </div>
              <div className="text-left flex-1 min-w-0">
                <h3 className="font-bold text-slate-800 text-[15px] group-hover:text-indigo-700 transition-colors truncate">
                  학원 운영 메뉴 이동
                </h3>
                <p className="text-[12px] font-bold text-slate-400 mt-1 truncate">
                  {taDashboardEntry.labels.length > 0
                    ? `${taDashboardEntry.labels.join(" · ")} 등 허용된 메뉴 이용`
                    : "허용된 학원 대시보드 메뉴로 이동"}
                </p>
              </div>
              <span className="text-slate-300 group-hover:text-indigo-600 font-bold transition-colors">➔</span>
            </button>
          )}

          {isInstructorLogin && (
            <button
              onClick={() => router.push("/home")}
              className="w-full flex items-center gap-4 bg-white p-4 rounded-xl border border-slate-200 shadow-sm hover:border-indigo-500 hover:shadow-md transition-all group mt-2"
            >
              <div className="w-12 h-12 bg-indigo-50 rounded-full flex items-center justify-center text-2xl group-hover:bg-indigo-500 transition-colors shrink-0">
                <span className="group-hover:text-white transition-colors">🏠</span>
              </div>
              <div className="text-left flex-1 min-w-0">
                <h3 className="font-bold text-slate-800 text-[15px] group-hover:text-indigo-700 transition-colors truncate">메인 메뉴 (Home)</h3>
                <p className="text-[12px] font-bold text-slate-400 mt-1 truncate">일반 강사 대시보드로 이동</p>
              </div>
              <span className="text-slate-300 group-hover:text-indigo-600 font-bold transition-colors">➔</span>
            </button>
          )}
        </div>

        <div className="p-4 bg-white border-t border-slate-100 flex justify-center">
          <button
            onClick={handleLogout}
            className="text-sm font-bold text-slate-400 hover:text-rose-500 transition-colors underline"
          >
            로그아웃
          </button>
        </div>
      </div>
    </div>
  );
}
