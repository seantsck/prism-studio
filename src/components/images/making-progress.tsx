"use client";

import { useEffect, useState } from "react";

/** About how long an engine takes to draw a picture (seconds): what the progress estimate is measured against. */
export const typicalSeconds = (engine: string, edit = false) => (/mock/i.test(engine) ? 4 : edit ? 60 : 50);

/**
 * A picture being made, in its own shape: a moving shimmer, where the job is (waiting to start, drawing, saving), how
 * long it has run, and an estimate of how far along it is. Engines report no progress of their own, so the percentage
 * is an estimate from the time a picture usually takes, never 100% before it is done; a job waiting again after a
 * problem says what the problem was instead.
 */
export function MakingProgress({
  status,
  startedAt,
  createdAt,
  engine,
  ratio,
  retrying,
  noun,
  testId,
  edit = false,
  compact = false,
  tiny = false,
}: {
  status: string;
  startedAt: string | null;
  createdAt: string;
  engine: string;
  /** "16:9", "2:3" */
  ratio: string | null;
  retrying: string | null;
  /** what is being made, for its stage line: "cover", "picture" */
  noun: string;
  /** the card's test id; its parts are `${testId}-percent`, `-stage`, `-retrying` */
  testId: string;
  edit?: boolean;
  compact?: boolean;
  /** a thumbnail: the percentage and its bar only */
  tiny?: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  const started = startedAt ? Date.parse(startedAt) : null;
  const since = Math.max(0, Math.round((now - (started ?? Date.parse(createdAt))) / 1000));
  const typical = typicalSeconds(engine, edit);
  const drawing = !!started && status !== "ingesting" && status !== "queued";
  const percent =
    status === "ingesting" ? 97 : drawing ? Math.min(95, Math.round(5 + (90 * since) / typical)) : 2;
  const stage = retrying
    ? "Waiting to try again"
    : status === "ingesting"
      ? `Saving your ${noun}`
      : drawing
        ? since > typical * 1.5
          ? "Still drawing: taking longer than usual"
          : `Drawing your ${noun}`
        : status === "submitting" || status === "submitted"
          ? "Sending it to the engine"
          : "Waiting to start";
  const [w, h] = (ratio ?? "2:3").split(":").map(Number);
  if (tiny)
    return (
      <div
        className="relative flex flex-col items-center justify-center gap-1 overflow-hidden rounded-lg border border-accent/40 bg-panel"
        style={{ aspectRatio: `${w || 2} / ${h || 3}` }}
        data-testid={testId}
        data-percent={percent}
        title={retrying ?? stage}
      >
        <div className="pointer-events-none absolute inset-0 animate-pulse bg-gradient-to-br from-accent/10 via-transparent to-accent/5" />
        <div
          className="relative text-[15px] font-semibold tabular-nums"
          data-testid={`${testId}-percent`}
          suppressHydrationWarning
        >
          {retrying ? "…" : `${percent}%`}
        </div>
        <div className="relative h-1 w-16 overflow-hidden rounded-full bg-line">
          <div
            className="h-full prism-gradient transition-all duration-500"
            style={{ width: `${percent}%` }}
          />
        </div>
      </div>
    );
  return (
    <div
      className="relative flex flex-col items-center justify-center overflow-hidden rounded-lg border border-accent/40 bg-panel px-3 text-center"
      style={{ aspectRatio: `${w || 2} / ${h || 3}` }}
      data-testid={testId}
      data-percent={percent}
      aria-live="polite"
    >
      <div className="pointer-events-none absolute inset-0 animate-pulse bg-gradient-to-br from-accent/10 via-transparent to-accent/5" />
      <div
        className="pointer-events-none absolute inset-y-0 -left-1/2 w-1/2 bg-gradient-to-r from-transparent via-white/[0.06] to-transparent"
        style={{ animation: "making-sweep 1.8s linear infinite" }}
      />
      <style>{`@keyframes making-sweep { from { transform: translateX(0) } to { transform: translateX(400%) } }`}</style>
      <div className={compact ? "relative space-y-1" : "relative space-y-2"}>
        <div
          className={`${compact ? "text-[22px]" : "text-[34px]"} font-semibold tabular-nums text-fg`}
          data-testid={`${testId}-percent`}
          suppressHydrationWarning
        >
          {retrying ? "…" : `${percent}%`}
        </div>
        <div
          className={compact ? "text-[11.5px] font-medium" : "text-[13px] font-medium"}
          data-testid={`${testId}-stage`}
        >
          {stage}
        </div>
        <div className={`mx-auto h-1.5 ${compact ? "w-24" : "w-40"} overflow-hidden rounded-full bg-line`}>
          <div
            className="h-full prism-gradient transition-all duration-500"
            style={{ width: `${percent}%` }}
          />
        </div>
        <div className="text-[11px] text-muted" suppressHydrationWarning>
          {since}s{drawing ? ` · usually about ${typical}s` : ""}
          {edit ? ` · a change to a ${noun}` : ""}
        </div>
        {retrying ? (
          <p className="max-w-[28ch] text-[11px] text-warn" data-testid={`${testId}-retrying`}>
            {retrying}
          </p>
        ) : compact ? null : (
          <p className="max-w-[28ch] text-[11px] text-faint">
            The percentage is an estimate from the usual time.
          </p>
        )}
      </div>
    </div>
  );
}
