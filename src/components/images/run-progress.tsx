"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui";

/**
 * RUN PROGRESS (docs/run-progress.md): one bar for a batch the creator started (pictures redone, lines recorded,
 * sounds, backgrounds, music), like the Film page's: its parts done, being made, waiting their turn, failed. The run is
 * the items asked for, kept for this tab, so a reload still shows it; it ends when every item is done or failed.
 */
export interface RunCounts {
  total: number;
  done: number;
  working: number;
  waiting: number;
  failed: number;
}

export interface ItemState {
  /** being made (queued or running on the server) */
  working: boolean;
  /** confirmed, waiting in this page for a free slot */
  waiting: boolean;
  /** its last try failed */
  failed: boolean;
}

/** a just-asked item that the page has not yet seen being made counts as being made for this long */
const STARTING_MS = 30_000;

export function useRun(key: string) {
  const [run, setRun] = useState<{ ids: string[]; at: number } | null>(null);
  const seen = useRef(new Set<string>());
  useEffect(() => {
    try {
      const raw = JSON.parse(sessionStorage.getItem(key) ?? "null") as { ids?: unknown; at?: unknown } | null;
      if (raw && Array.isArray(raw.ids) && typeof raw.at === "number")
        // read after the first paint (the server has no storage), as the other boxes do
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setRun({ ids: raw.ids.filter((x): x is string => typeof x === "string"), at: raw.at });
    } catch {
      /* no storage: the run is shown until the page is left */
    }
  }, [key]);
  const save = useCallback(
    (next: { ids: string[]; at: number } | null) => {
      setRun(next);
      seen.current = new Set();
      try {
        if (next) sessionStorage.setItem(key, JSON.stringify(next));
        else sessionStorage.removeItem(key);
      } catch {
        /* the run is still shown until the page is left */
      }
    },
    [key],
  );
  /** a new run of these items (adding to one still going) */
  const start = useCallback(
    (ids: string[]) =>
      save(
        run && run.ids.length
          ? { ids: [...new Set([...run.ids, ...ids])], at: run.at }
          : { ids: [...new Set(ids)], at: Date.now() },
      ),
    [run, save],
  );
  const clear = useCallback(() => save(null), [save]);
  /** the run's counts, from each item's state now (null: the item is gone, counted done) */
  const tally = (stateOf: (id: string) => ItemState | null): RunCounts | null =>
    run ? tallyRun(run, Date.now(), seen.current, stateOf) : null;
  return { run, start, clear, tally };
}

/**
 * The run's counts. An item seen being made is remembered in `seen`; one asked for moments ago and not seen yet counts
 * as being made (the page has not caught up), never as done.
 */
export function tallyRun(
  run: { ids: string[]; at: number },
  now: number,
  seen: Set<string>,
  stateOf: (id: string) => ItemState | null,
): RunCounts | null {
  if (run.ids.length === 0) return null;
  const c: RunCounts = { total: run.ids.length, done: 0, working: 0, waiting: 0, failed: 0 };
  const young = now - run.at < STARTING_MS;
  for (const id of run.ids) {
    const s = stateOf(id);
    if (s?.working) seen.add(id);
    if (!s) c.done++;
    else if (s.working) c.working++;
    else if (s.waiting) c.waiting++;
    else if (!seen.has(id) && young) c.working++;
    else if (s.failed) c.failed++;
    else c.done++;
  }
  return c;
}

/** The bar: the run's parts, and what to do when it ends. */
export function RunProgress({
  counts,
  doing,
  noun,
  onClear,
  onStop,
  serverHeld = false,
  testId,
}: {
  counts: RunCounts;
  /** "Redoing", "Recording", "Making" */
  doing: string;
  /** "picture", "line", "sound" */
  noun: string;
  onClear: () => void;
  /** drops what waits its turn (null: nothing to stop) */
  onStop?: (() => void) | null;
  /** what waits its turn is kept on the server (docs/film-waiting-list.md), not in this page: the page can be closed */
  serverHeld?: boolean;
  testId: string;
}) {
  const { total, done, working, waiting, failed } = counts;
  const finished = done + failed >= total;
  const plural = (n: number) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  const pct = (n: number) => `${(n / total) * 100}%`;
  const parts = [
    done ? `${done} done` : "",
    working ? `${working} being made` : "",
    waiting ? `${waiting} waiting for a free slot` : "",
    failed ? `${failed} failed` : "",
  ].filter(Boolean);
  return (
    <div
      className="max-w-[80ch] space-y-1.5 border border-line p-2"
      role="status"
      aria-live="polite"
      data-testid={testId}
      data-done={done}
      data-total={total}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium">
          {finished
            ? failed
              ? `${done} of ${plural(total)} done.`
              : `✓ ${plural(total)} done.`
            : `${doing} ${plural(total)}: ${done} of ${total} done`}
        </span>
        <span className="flex items-center gap-2">
          {!finished && waiting && onStop ? (
            <Button type="button" size="sm" variant="ghost" onClick={onStop} data-testid={`${testId}-stop`}>
              Stop the {waiting} waiting
            </Button>
          ) : null}
          {finished ? (
            <button type="button" className="text-[11.5px] text-accent hover:underline" onClick={onClear}>
              Hide
            </button>
          ) : null}
        </span>
      </div>
      <div
        className="flex h-2.5 w-full overflow-hidden rounded-md bg-panel2"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        aria-label={`${doing} ${noun}s`}
      >
        <div className="bg-pass transition-[width] duration-500" style={{ width: pct(done) }} />
        <div
          className="animate-pulse prism-gradient motion-reduce:animate-none"
          style={{ width: pct(working) }}
        />
        <div className="bg-accent/35" style={{ width: pct(waiting) }} />
        <div className="bg-fail/70" style={{ width: pct(failed) }} />
      </div>
      <p className="text-[11.5px] text-muted" data-testid={`${testId}-parts`}>
        {parts.join(" · ")}
        {!finished
          ? serverHeld
            ? ". You can close this page: what waits its turn is kept by Prism and starts on its own."
            : waiting
              ? ". Keep this page open: what waits its turn is sent from here as slots free up."
              : ". You can leave this page: what was started keeps going."
          : failed
            ? ". Make the failed ones again when you are ready."
            : ""}
      </p>
    </div>
  );
}
