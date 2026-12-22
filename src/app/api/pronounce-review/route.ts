import { NextResponse } from "next/server";

/* /api/pronounce-review — 종료됨 (410 Gone)
   2026-12-22: Suno 발음 교정기 서비스 종료에 따라 라우트를 내렸다.
   외부 AI 호출은 전혀 일어나지 않으며, DB 테이블(aimm_pronounce_runs)은 보존한다. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function gone(): NextResponse {
  return new NextResponse(JSON.stringify({ ok: false, error: "discontinued" }), {
    status: 410,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      Vary: "Origin",
    },
  });
}

export async function GET(): Promise<NextResponse> {
  return gone();
}

export async function POST(): Promise<NextResponse> {
  return gone();
}

export async function OPTIONS(): Promise<NextResponse> {
  return gone();
}
