# `logica_board ↔ logica-admin` 서명 SSO & 데이터 브리지 연동 규격서

분리된 두 프로덕션 프로젝트(`logica-admin` 학원 포털 ↔ `logica_board` 전자칠판)를 물리 DB 병합 없이 안전하게 연결하는 **일회용 서명 SSO + 테넌트 매핑 + 수업 데이터 브리지** 규격입니다.

---

## 1. 양쪽 Vercel 환경변수 설정 (필수 1회)

24자 이상의 동일한 난수 비밀키(예: `openssl rand -hex 32`)를 두 프로젝트에 공통 등록합니다.

### `logica-admin` 환경변수
```env
LOGICA_BRIDGE_SHARED_SECRET="<32바이트_공통_비밀키>"
NEXT_PUBLIC_LOGICA_BOARD_URL="https://board.logicamath.com"
```

### `logica_board` 환경변수
```env
LOGICA_BRIDGE_SHARED_SECRET="<동일한_32바이트_공통_비밀키>"
LOGICA_ADMIN_BASE_URL="https://admin.logicamath.com"
```

---

## 2. `logica-admin` 개통 완료 엔드포인트 4종

| 메서드 & 경로 | 인증 방식 | 설명 |
| :--- | :--- | :--- |
| `POST /api/bridge/sso/issue` | `logica-admin` 교직원 세션 (`Bearer` / 쿠키) | 2분 유효 일회용 `sso_handoff` 티켓 발급 + `bridge_sso_nonce` 적재 + `launchUrl` 반환 |
| `POST /api/bridge/sso/verify` | 서버 간 `x-logica-bridge-secret` (또는 HMAC) | `logica_board`가 전달한 티켓 서명 검증 + `consume_bridge_sso_nonce`로 1회 소비(재사용 차단) + 8시간 `bridgeSessionToken` 발급 |
| `GET /api/bridge/board/context` | `Bearer <bridgeSessionToken>` 또는 서버 HMAC | 담당 반·수강생 명단(`privacy=board` 시 `김○준` 마스킹 기본값) 및 수업 문항·사고력 분류 조회 (대외비 진단/입학 문항 자동 차단) |
| `POST /api/bridge/board/clinic-sync` | `Bearer <bridgeSessionToken>` 또는 서버 HMAC | 전자칠판 수업 중 발생한 학생별 오답 문항을 소속 지점 검증 후 `student_incorrect_record`(`source_type='BOARD_LIVE'`)에 즉시 적재 |

---

## 3. `logica_board` 저장소에 추가할 수신 라우트 예시 (`app/api/sso/callback/route.ts`)

`logica_board` 프로젝트 작업 시 아래 라우트 파일 1개만 추가하면 학원 포털 상단의 **🖥️ 전자칠판 열기** 버튼과 즉시 연결됩니다.

```ts
// logica_board: src/app/api/sso/callback/route.ts
import { NextRequest, NextResponse } from "next/server";

export async function GET(req: NextRequest) {
  const token = req.nextUrl.searchParams.get("token") || "";
  const nextPath = req.nextUrl.searchParams.get("next") || "/";
  const adminBase = (process.env.LOGICA_ADMIN_BASE_URL || "").replace(/\/+$/, "");
  const sharedSecret = process.env.LOGICA_BRIDGE_SHARED_SECRET || "";

  if (!token || !adminBase || !sharedSecret) {
    return NextResponse.redirect(new URL("/login?error=sso_missing_config", req.url));
  }

  const verifyRes = await fetch(`${adminBase}/api/bridge/sso/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-logica-bridge-secret": sharedSecret,
    },
    body: JSON.stringify({ token }),
    cache: "no-store",
  });

  const data = await verifyRes.json();
  if (!verifyRes.ok || !data?.success) {
    return NextResponse.redirect(new URL("/login?error=sso_invalid_or_expired", req.url));
  }

  // data.teacher (instructorId, name, email, role) 및 data.tenant (tenantId, businessNumberDigits)로
  // logica_board 로컬 세션 쿠키 설정 + data.bridgeSessionToken 을 HttpOnly 쿠키에 저장
  const safeNext = nextPath.startsWith("/") && !nextPath.startsWith("//") ? nextPath : "/";
  const res = NextResponse.redirect(new URL(safeNext, req.url));
  res.cookies.set("logica_admin_bridge_token", data.bridgeSessionToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: 8 * 60 * 60,
  });
  return res;
}
```
