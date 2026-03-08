import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Magical Codex",
  description: "Realtime cloud agent workspace",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
