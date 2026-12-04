// src/app/(dashboard)/layout.tsx
"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import {
  clearServerSessionCookies,
  syncServerSessionCookies,
} from "@/lib/clientSessionSync";
import { purgeAllSharedRealtimeChannels } from "@/lib/postgresRealtimeHub";
import {
  forceSignOutBlockedInstructor,
  isResignedInstructor,
} from "@/lib/session";
import FloatingChat from "@/components/FloatingChat";
import AcademyUpcomingMeetingsBanner from "@/components/common/AcademyUpcomingMeetingsBanner";
import { DesktopPushManager } from "@/components/common/DesktopPushManager";
import Sidebar from "@/components/Sidebar";
import TopHeader from "@/components/TopHeader";
import ProfileModal from "@/components/ProfileModal";

interface LayoutData {
  instId: string;
  name: string;
  profileImgUrl: string;
  isSuperAdmin: boolean;
}

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const router = useRouter();

  const [layoutData, setLayoutData] = useState<LayoutData>({
    instId: "",
    name: "",
    profileImgUrl: "",
    isSuperAdmin: false,
  });
  const [isSessionVerified, setIsSessionVerified] = useState(false);
  const [isProfileOpen, setIsProfileOpen] = useState(false);

  useEffect(() => {
    let isMounted = true;
    let kickedOut = false;

    const kickBlockedAccount = async (message: string) => {
      if (kickedOut) return;
      kickedOut = true;
      if (isMounted) {
        setIsSessionVerified(false);
        setLayoutData({
          instId: "",
          name: "",
          profileImgUrl: "",
          isSuperAdmin: false,
        });
      }
      await forceSignOutBlockedInstructor();
      alert(message);
      router.replace("/");
    };

    const fetchLayoutData = async (isRecheck = false) => {
      const {
        data: { session },
        error: sessionError,
      } = await supabase.auth.getSession();
      const user = session?.user ?? null;

      if (sessionError || !user || !user.id) {
        purgeAllSharedRealtimeChannels({ defaultClientOnly: true });
        if (isMounted) setIsSessionVerified(false);
        router.replace("/");
        return;
      }

      // DB에서 강사 정보 및 재직(퇴사) 여부를 먼저 검증한 뒤 화면 렌더링 허용
      const { data: instructor, error: instErr } = await supabase
        .from("instructor")
        .select("*")
        .eq("instructor_id", user.id)
        .maybeSingle();

      if (instErr && isRecheck) {
        // 일시적 네트워크 끊김 시 기존 검증 상태 유지
        return;
      }

      if (!instructor) {
        await kickBlockedAccount("강사 계정 정보를 찾을 수 없습니다. 다시 로그인해주세요.");
        return;
      }

      if (isResignedInstructor(instructor)) {
        await kickBlockedAccount("퇴사 처리된 계정은 접속할 수 없습니다.");
        return;
      }

      if (String(instructor.status || "").trim() === "가입대기") {
        await kickBlockedAccount(
          "가입 승인 대기 중인 계정입니다. 최고 관리자 승인 후 이용할 수 있습니다."
        );
        return;
      }

      if (!isMounted) return;

      if (session?.access_token) {
        try {
          supabase.realtime.setAuth(session.access_token);
        } catch {
          // ignore
        }
      }

      localStorage.setItem("logica_instructor_id", instructor.instructor_id);
      if (instructor.name) {
        localStorage.setItem("logica_instructor_name", instructor.name);
      }
      if (instructor.role) {
        localStorage.setItem("logica_instructor_role", instructor.role);
      }
      localStorage.setItem(
        "logica_instructor_position",
        instructor.position || ""
      );
      if (instructor.tenant_id) {
        localStorage.setItem("logica_tenant_id", instructor.tenant_id);
      }

      if (!isRecheck && session?.access_token) {
        void syncServerSessionCookies(
          session.access_token,
          instructor.tenant_id
        );
      }

      const role = String(instructor.role || "").toUpperCase();
      const pos = String(instructor.position || "");

      const isSuperAdmin =
        role === "SUPER_ADMIN" ||
        ["ADMIN", "MANAGER", "PRINCIPAL"].includes(role) ||
        pos.includes("원장") ||
        pos.includes("실장") ||
        pos.includes("대장") ||
        pos.includes("최고관리자");

      setLayoutData({
        instId: instructor.instructor_id,
        name: instructor.name,
        profileImgUrl:
          instructor.profile_image_url || instructor.profile_image || "",
        isSuperAdmin,
      });
      setIsSessionVerified(true);
    };

    void fetchLayoutData(false);

    // 창/탭을 켜둔 상태에서 퇴사 처리된 경우에도 탭 복귀 시 즉시 퇴출
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        void fetchLayoutData(true);
      }
    };
    window.addEventListener("visibilitychange", handleVisibility);

    return () => {
      isMounted = false;
      window.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [router]);

  const handleLogout = async () => {
    if (confirm("로그아웃 하시겠습니까?")) {
      setIsSessionVerified(false);
      setLayoutData({
        instId: "",
        name: "",
        profileImgUrl: "",
        isSuperAdmin: false,
      });
      purgeAllSharedRealtimeChannels({ defaultClientOnly: true });
      await supabase.auth.signOut({ scope: "local" }).catch(() => {});
      localStorage.clear();
      sessionStorage.clear();
      await clearServerSessionCookies();
      router.replace("/");
    }
  };

  if (!isSessionVerified) {
    return <div className="h-screen w-full bg-slate-50" />;
  }

  return (
    <div className="h-screen flex overflow-hidden text-slate-800 bg-slate-50 relative">
      <Sidebar />

      <div className="flex-1 flex flex-col min-w-0 h-full bg-slate-50 relative">
        <TopHeader
          instId={layoutData.instId}
          instructorName={layoutData.name}
          profileImgUrl={layoutData.profileImgUrl}
          isSuperAdmin={layoutData.isSuperAdmin}
          onOpenProfile={() => setIsProfileOpen(true)}
          onLogout={handleLogout}
        />

        <AcademyUpcomingMeetingsBanner
          instId={layoutData.instId}
          instName={layoutData.name}
        />

        <main className="flex-1 flex flex-col min-w-0 overflow-hidden relative z-10 pt-4">
          {children}
        </main>
      </div>

      {isProfileOpen && (
        <ProfileModal
          isOpen={isProfileOpen}
          onClose={() => setIsProfileOpen(false)}
          instId={layoutData.instId}
          instructorName={layoutData.name}
        />
      )}

      {layoutData.instId && <FloatingChat instId={layoutData.instId} />}
      {layoutData.instId && (
        <DesktopPushManager portal="academy" instId={layoutData.instId} />
      )}
    </div>
  );
}