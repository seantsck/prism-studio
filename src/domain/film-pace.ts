/**
 * How fast a Film run gets through its shots (docs/film-waiting-list.md): the median time between one clip finishing
 * and the next, over an engine's latest finished clips in the project. Unlike one clip's own time, this already counts
 * how many the engine films at once (Runway films one after another). Gaps longer than a pause (nothing being filmed)
 * are left out; with fewer than 3 gaps there is no pace yet, so no time is made up.
 */
export const PAUSE_MS = 15 * 60_000;

export function filmPace(completedAt: string[]): number | null {
  const times = completedAt
    .map((t) => Date.parse(t))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < times.length; i++) {
    const gap = times[i]! - times[i - 1]!;
    if (gap > 0 && gap <= PAUSE_MS) gaps.push(gap / 1000);
  }
  if (gaps.length < 3) return null;
  gaps.sort((a, b) => a - b);
  const mid = Math.floor(gaps.length / 2);
  const m = gaps.length % 2 ? gaps[mid]! : (gaps[mid - 1]! + gaps[mid]!) / 2;
  return Math.max(1, Math.round(m));
}

/**
 * How long the shots left in a run should take: at the run's pace when there is one, else (no pace yet) each clip at
 * the engine's usual time, one after another. null when there is nothing to go by.
 */
export function filmTimeLeft(left: number, pace: number | null, typical: number | null): number | null {
  if (left <= 0) return 0;
  if (pace) return left * pace;
  if (typical) return left * typical;
  return null;
}

/** 3,000 s → "about 50 minutes"; 13,800 s → "about 3 h 50 min" (to the nearest 5 minutes past an hour) */
export function roughDuration(seconds: number): string {
  if (seconds < 90) return "about a minute";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} minutes`;
  const rounded = Math.round(minutes / 5) * 5;
  const h = Math.floor(rounded / 60);
  const m = rounded % 60;
  return `about ${h} h${m ? ` ${m} min` : ""}`;
}
