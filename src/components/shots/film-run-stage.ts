import type { ClipShot } from "@/server/episode-clips";

export type Stage =
  "clip" | "making" | "finishing" | "failed" | "stopped" | "problem" | "voices" | "approve" | "ready";

export function stageOf(s: ClipShot): Stage {
  if (s.clip) return "clip";
  if (s.making) return "making";
  if (s.finishing) return "finishing";
  if (s.problem) return "problem";
  if (s.hasLines && !s.recorded) return "voices";
  if (!s.approved) return "approve";
  if (s.failed) return "failed";
  if (s.stopped) return "stopped";
  return "ready";
}

export type RunStage = Stage | "waiting" | "notStarted" | "sending";

/**
 * What a shot of THIS run is now (docs/film-every-shot.md): an old failure or stop from before the run started is not
 * this run's result; a shot the server has just taken counts as about to start until the page catches up; a shot the
 * server would not start says so (its tile says why); one waiting in the page is waiting its turn.
 */
export function filmRunStage(
  x: ClipShot,
  run: { waitingIds: Set<string>; notStarted: Record<string, string>; runAt: number },
): RunStage {
  const st = stageOf(x);
  if (st === "clip" || st === "making" || st === "finishing") return st;
  if (run.waitingIds.has(x.id)) return "waiting";
  if (run.notStarted[x.id]) return "notStarted";
  const old = !x.lastTryAt || Date.parse(x.lastTryAt) < run.runAt;
  if ((st === "failed" || st === "stopped" || st === "ready") && old && run.runAt > 0) return "sending";
  return st;
}
