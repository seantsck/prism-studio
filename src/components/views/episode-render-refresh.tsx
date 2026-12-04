"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/** 5B-V4: while a render is active, re-read the page every 4 s (a render runs for minutes; each re-read uses a database connection) so its state and progress stay current. */
export function RenderAutoRefresh({ active }: { active: boolean }) {
  const router = useRouter();
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => router.refresh(), 4000);
    return () => clearInterval(t);
  }, [active, router]);
  return null;
}
