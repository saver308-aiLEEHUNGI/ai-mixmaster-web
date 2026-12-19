import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "AI MIX MASTERING",
  description: "AI MIX MASTERING — AI 믹싱·마스터링 스튜디오 (무료 오픈 베타)",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
