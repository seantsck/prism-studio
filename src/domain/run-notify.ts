/**
 * Telling the creator about a long run (docs/run-notifications.md): what a run's jobs add up to, whether it is
 * finished or seems stuck, and the words of the message. Pure: the worker supplies the job statuses and the clock.
 */
export interface RunJob {
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface RunTally {
  total: number;
  done: number;
  failed: number;
  stopped: number;
  /** not finished yet (being made, or waiting its turn) */
  left: number;
  /** the latest moment something in the run started or finished (ms) */
  lastMoved: number;
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

/** A try with no job (removed) counts as finished: a run never waits forever for it. */
export function tallyRun(attempts: number, jobs: RunJob[]): RunTally {
  const done = jobs.filter((j) => j.status === "succeeded").length;
  const failed = jobs.filter((j) => j.status === "failed").length;
  const stopped = jobs.filter((j) => j.status === "cancelled").length;
  const left = jobs.filter((j) => !TERMINAL.has(j.status)).length;
  const lastMoved = Math.max(
    0,
    ...jobs
      .flatMap((j) => [j.startedAt, j.completedAt, j.createdAt].filter((t): t is string => !!t))
      .map(Date.parse),
  );
  return { total: attempts, done, failed, stopped, left, lastMoved };
}

/** Nothing finished or started for this long while shots are left: the creator is told once, then every few hours. */
export const STALL_MS = 45 * 60_000;
export const STALL_REPEAT_MS = 3 * 60 * 60_000;

export type RunNews = { kind: "finished" } | { kind: "stalled"; minutes: number } | null;

export function runNews(t: RunTally, now: number, stalledNotifiedAt: string | null): RunNews {
  if (t.left === 0) return { kind: "finished" };
  const still = now - t.lastMoved;
  if (t.lastMoved > 0 && still >= STALL_MS) {
    const last = stalledNotifiedAt ? Date.parse(stalledNotifiedAt) : 0;
    if (now - last >= STALL_REPEAT_MS) return { kind: "stalled", minutes: Math.round(still / 60_000) };
  }
  return null;
}

/** what one item of a run is called, and what was done to it, by the run's kind */
const WORDS: Record<string, { one: string; many: string; done: string; again: string }> = {
  film: { one: "shot", many: "shots", done: "filmed", again: "Press Film again to retry them." },
  pictures: { one: "picture", many: "pictures", done: "made", again: "Make them again to retry them." },
  redo: { one: "picture", many: "pictures", done: "redone", again: "Redo them again to retry them." },
  voices: { one: "line", many: "lines", done: "recorded", again: "Record them again to retry them." },
  sound: { one: "sound", many: "sounds", done: "made", again: "Make them again to retry them." },
  music: {
    one: "piece of music",
    many: "pieces of music",
    done: "composed",
    again: "Make them again to retry them.",
  },
  backgrounds: {
    one: "background",
    many: "backgrounds",
    done: "made",
    again: "Make them again to retry them.",
  },
  looks: { one: "picture", many: "pictures", done: "made", again: "Make them again to retry them." },
  places: { one: "picture", many: "pictures", done: "made", again: "Make them again to retry them." },
  cast: { one: "picture", many: "pictures", done: "made", again: "Make them again to retry them." },
};

/** The words of a message: a short title (push) and a few lines (email). */
export function runMessage(
  title: string,
  t: RunTally,
  news: Exclude<RunNews, null>,
  kind = "film",
): { subject: string; body: string } {
  if (kind === "render") {
    if (news.kind === "stalled")
      return {
        subject: `${title}: nothing has moved for ${news.minutes} minutes`,
        body: `The episode video hasn't moved for ${news.minutes} minutes. Open the page to check: if it stays stuck, the render worker may be down.`,
      };
    return t.done
      ? { subject: `${title} is ready`, body: "Your episode video is ready to watch and download." }
      : {
          subject: `${title} could not be made`,
          body: "The episode video stopped with an error. Open the page to see why, and press Try again (the parts already made are kept).",
        };
  }
  const w = WORDS[kind] ?? WORDS.film!;
  if (news.kind === "stalled")
    return {
      subject: `${title}: nothing has moved for ${news.minutes} minutes`,
      body: `${t.done} of ${t.total} done, ${t.left} still to go, but nothing has started or finished for ${news.minutes} minutes. Open the page to check, or Stop.`,
    };
  const extra = [t.failed ? `${t.failed} failed` : "", t.stopped ? `${t.stopped} stopped` : ""]
    .filter(Boolean)
    .join(", ");
  return {
    subject: t.failed || t.stopped ? `${title}: done, ${extra}` : `${title}: all done`,
    body: `${t.done} ${t.done === 1 ? w.one : w.many} of ${t.total} ${w.done}${extra ? `; ${extra}. ${w.again}` : "."}`,
  };
}
