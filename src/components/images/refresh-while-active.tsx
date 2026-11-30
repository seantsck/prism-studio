"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";

/**
 * One re-read of the page at a time, shared by every RefreshWhileActive on it. A page that takes longer to render
 * than the interval would otherwise be asked again before its answer arrived, each new request dropping the one in
 * flight, so nothing on it would ever change until it was reloaded by hand.
 */
const shared = { inFlightSince: 0, lastDone: 0 };
/** A re-read that never reports back (its component left mid-way) stops blocking the others after this long. */
const STUCK_MS = 30_000;
/** How long the page keeps being read after nothing is active any more. */
const LINGER_MS = 8_000;

/** Re-renders the page every few seconds while an image is still being made; stops when nothing is active. */
export function RefreshWhileActive({ active, intervalMs = 2000 }: { active: boolean; intervalMs?: number }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const mine = useRef(false);
  const wasActive = useRef(false);

  // this one's re-read has arrived and rendered: the next may go
  useEffect(() => {
    if (pending || !mine.current) return;
    mine.current = false;
    shared.inFlightSince = 0;
    shared.lastDone = Date.now();
  }, [pending]);

  // a little after the last one finishes the page is read a few more times: what was just made can take a moment to
  // be saved, and without these reads it would only appear when the page is reloaded
  const [lingering, setLingering] = useState(false);
  useEffect(() => {
    if (active) return;
     
    setLingering(wasActive.current);
    wasActive.current = false;
    const t = setTimeout(() => setLingering(false), LINGER_MS);
    return () => clearTimeout(t);
  }, [active]);
  useEffect(() => {
    if (active) wasActive.current = true;
  }, [active]);

  useEffect(() => {
    if (!active && !lingering) return;
    const timer = setInterval(() => {
      const now = Date.now();
      if (shared.inFlightSince && now - shared.inFlightSince < STUCK_MS) return;
      if (now - shared.lastDone < intervalMs) return;
      shared.inFlightSince = now;
      mine.current = true;
      start(() => router.refresh());
    }, 300);
    return () => clearInterval(timer);
  }, [active, lingering, intervalMs, router]);

  // leaving mid-way never blocks the others
  useEffect(
    () => () => {
      if (mine.current) shared.inFlightSince = 0;
    },
    [],
  );
  return null;
}
