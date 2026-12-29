import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // R2(S3 SDK)·Supabase service role 은 Node 런타임 전용
  serverExternalPackages: ["@aws-sdk/client-s3", "@aws-sdk/s3-request-presigner"],
  // 단독 앱 본문(단일 HTML 앱)은 public/app.html 에서 / 로 서빙한다.
  async rewrites() {
    return [{ source: "/", destination: "/app.html" }];
  },
  async headers() {
    return [
      {
        source: "/api/:path*",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
      {
        source: "/app.html",
        headers: [{ key: "Cache-Control", value: "no-cache" }],
      },
      {
        // PWA: 설치된 앱 identity(id:"/")와 아이콘 경로를 고정 유지 — manifest는 항상 재검증
        source: "/manifest.json",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
          { key: "Content-Type", value: "application/manifest+json; charset=utf-8" },
        ],
      },
      {
        source: "/icons/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=86400" }],
      },
    ];
  },
};

export default nextConfig;
