/**
 * A RUN OF PICTURES: what the creator confirmed once ("make these 60 pictures for this price") and the page then
 * carries through on its own, a few at a time, while it stays open.
 *
 * An engine turns requests away for a while when too many reach it in a short time (a rate limit). Such a request is
 * not charged, and trying again later works, but only if the page stops pushing meanwhile: OpenAI, for one, counts the
 * requests it turned away against the same limit, so pictures that keep retrying beside each other keep it full. So:
 *
 *   - while the engine is turning a picture of the project away, nothing more is started;
 *   - a picture of this run that gave up for that reason is put back in the queue (a few times at most) instead of
 *     being left as failed, at the cost it was confirmed at;
 *   - after such a refusal the run waits (longer each time in a row), then goes on ONE picture at a time;
 *   - when the engine turns away several pictures in a row the run STOPS TRYING and says so. That is not a busy
 *     minute but a longer limit (OpenAI's daily allowance for an account, for one, which nothing here can hurry):
 *     the queue is kept, and the creator says when to try again.
 *
 * Pure: no clock of its own, no storage, no server. The page keeps the run (this tab's session storage) and asks here
 * what the latest read of the Shots means for it.
 */

/** How often one Shot is put back after the engine turned its picture away, before it is left as not made. */
export const PUT_BACK_MAX = 3;
/** How long nothing is started after the engine turned a picture away (doubled for each one in a row). */
export const COOL_DOWN_MS = 60_000;
/** After this many pictures turned away in a row the run stops trying on its own. */
export const PAUSE_AFTER = 3;
/**
 * How long a picture this run started may be neither being made, made nor failed in what the page reads before the run
 * stops waiting for it (the read can be a moment behind; a picture can also finish without becoming the Shot's own).
 */
export const UNSEEN_MS = 45_000;

export interface PictureRun {
  /** the engine, as `provider/model` */
  model: string;
  /** when the creator confirmed it (ms) */
  at: number;
  /** still to start, in order, each at the cost it was confirmed at */
  items: Array<{ id: string; costUsd: number }>;
  /**
   * Started by this run and not settled yet. `before`: the failed try the Shot already had when this run started its
   * picture (null: none), so that an earlier failure is never taken for this run's; `at`: when it was started (ms).
   */
  started?: Record<string, { before: string | null; at: number }>;
  /** how many times each Shot was put back after the engine turned its picture away */
  again?: Record<string, number>;
  /** the cost each Shot of this run was confirmed at: a Shot put back is sent at that cost, never a newer one */
  costs?: Record<string, number>;
  /** the engine turned a picture away during this run: from then on, one picture at a time */
  slow?: boolean;
  /** nothing more is started before this (ms) */
  holdUntil?: number;
  /** pictures of this run the engine turned away one after another, with none made in between */
  refusedInARow?: number;
  /** the run has stopped trying on its own (see PAUSE_AFTER): nothing starts until the creator says to go on */
  paused?: boolean;
}

/** What the page reads of one Shot, as far as a run is concerned. */
export interface RunShot {
  id: string;
  /** its picture is being made */
  making: boolean;
  /** it has its picture (or one waits on the Shot to be chosen): nothing more to make here */
  done: boolean;
  /** its newest try failed: that try */
  failedTry: string | null;
  /** …because the engine kept turning it away (not charged; it can simply be made again) */
  refused: boolean;
}

export interface RunRead {
  shots: readonly RunShot[];
  /** pictures of the project the engine is turning away right now (each is waiting to try again) */
  refusing: number;
  now: number;
}

export interface RunSettled {
  /** the run as it stands after this read (null: over, nothing left to start or to wait for) */
  run: PictureRun | null;
  /** Shots put back in the queue by this read: the engine turned their picture away */
  putBack: string[];
  /** Shots the engine turned away once too often: left as not made, for the creator to make again */
  gaveUp: string[];
}

const sameRun = (a: PictureRun, b: PictureRun) => JSON.stringify(a) === JSON.stringify(b);

/**
 * What the latest read means for the run. A Shot it started that now has its picture is settled; one whose NEW try
 * failed because the engine turned it away is put back (and the run slows down and holds for a moment); one that
 * failed for another reason is left as failed. Returns the same `run` object when nothing changed.
 */
export function settleRun(run: PictureRun, read: RunRead): RunSettled {
  const byId = new Map(read.shots.map((s) => [s.id, s]));
  const started: NonNullable<PictureRun["started"]> = {};
  const again = { ...(run.again ?? {}) };
  const items = [...run.items];
  const putBack: string[] = [];
  const gaveUp: string[] = [];
  let slow = run.slow === true;
  let holdUntil = run.holdUntil ?? 0;
  let inARow = run.refusedInARow ?? 0;
  let paused = run.paused === true;
  if (read.refusing > 0) {
    slow = true;
    holdUntil = Math.max(holdUntil, read.now + COOL_DOWN_MS);
  }
  for (const [id, was] of Object.entries(run.started ?? {})) {
    const shot = byId.get(id);
    if (!shot) continue;
    if (shot.done) {
      // the engine is drawing again
      inARow = 0;
      continue;
    }
    if (shot.making) {
      started[id] = was;
      continue;
    }
    if (shot.failedTry && shot.failedTry !== was.before) {
      if (!shot.refused) continue;
      slow = true;
      inARow += 1;
      if (inARow >= PAUSE_AFTER) paused = true;
      holdUntil = Math.max(holdUntil, read.now + COOL_DOWN_MS * 2 ** (inARow - 1));
      const cost = run.costs?.[id];
      if (cost != null && (again[id] ?? 0) < PUT_BACK_MAX && !items.some((i) => i.id === id)) {
        again[id] = (again[id] ?? 0) + 1;
        items.push({ id, costUsd: cost });
        putBack.push(id);
      } else gaveUp.push(id);
      continue;
    }
    // neither being made, made nor newly failed: the read may be a moment behind what was just started
    if (read.now - was.at < UNSEEN_MS) started[id] = was;
  }
  // a hold that is over is forgotten, so a run at rest stays the same from read to read
  if (holdUntil <= read.now) holdUntil = 0;
  if (items.length === 0 && Object.keys(started).length === 0) return { run: null, putBack, gaveUp };
  const next: PictureRun = {
    model: run.model,
    at: run.at,
    items,
    ...(Object.keys(started).length ? { started } : {}),
    ...(Object.keys(again).length ? { again } : {}),
    ...(run.costs ? { costs: run.costs } : {}),
    ...(slow ? { slow: true } : {}),
    ...(holdUntil ? { holdUntil } : {}),
    ...(inARow ? { refusedInARow: inARow } : {}),
    ...(paused ? { paused: true } : {}),
  };
  return { run: sameRun(next, run) ? run : next, putBack, gaveUp };
}

export type RunWait =
  | "nothing" // nothing left to start
  | "paused" // the run stopped trying: the creator says when to go on
  | "refusing" // the engine is turning a picture away right now
  | "hold" // the pause after a refusal
  | "slots"; // the project has no free slot (in a slowed run: something is still being made)

/**
 * What to start now: the Shots to send (the server starts as many as fit in the project's free slots and says which
 * still wait), or why nothing is sent. A slowed run sends ONE Shot, and only when nothing else is being made.
 */
export function nextToSend(
  run: PictureRun,
  at: { activeInProject: number; atOnce: number; refusing: number; now: number },
): { send: PictureRun["items"] } | { send: null; wait: RunWait } {
  if (run.items.length === 0) return { send: null, wait: "nothing" };
  if (run.paused) return { send: null, wait: "paused" };
  if (at.refusing > 0) return { send: null, wait: "refusing" };
  if ((run.holdUntil ?? 0) > at.now) return { send: null, wait: "hold" };
  if (at.activeInProject >= (run.slow ? 1 : at.atOnce)) return { send: null, wait: "slots" };
  // a slowed run also waits for the picture it started itself, whatever the page last read of the project
  if (run.slow && Object.keys(run.started ?? {}).length > 0) return { send: null, wait: "slots" };
  return { send: run.slow ? run.items.slice(0, 1) : run.items };
}

export type RunPace = "paused" | "refusing" | "hold" | "slow";

/**
 * Why a run is not going at its usual pace, when the engine is the reason: the run stopped trying, the engine is
 * turning a picture away right now, the run is holding after that, or it goes one picture at a time from then on.
 * Null: no run, or nothing of the kind. (`settleRun` forgets a hold that is over at every read, so a hold still
 * recorded is one still held.)
 */
export function runPace(run: PictureRun | null, refusing: number): RunPace | null {
  if (!run) return null;
  return run.paused
    ? "paused"
    : refusing > 0
      ? "refusing"
      : run.holdUntil
        ? "hold"
        : run.slow
          ? "slow"
          : null;
}

/** The creator says to try again: a run that stopped trying goes on at once (still one picture at a time). */
export function resumeRun(run: PictureRun): PictureRun {
  const next = { ...run };
  delete next.paused;
  delete next.refusedInARow;
  delete next.holdUntil;
  return next;
}

/**
 * The run after a request for `sent` was answered: what started is no longer waiting and is watched until it settles;
 * what was skipped (it cannot be made after all) leaves the run; the rest keeps its place. `failedBefore`: each Shot's
 * failed try as the page read it before sending (see `PictureRun.started`). `prev`: the run as it is now (null: none,
 * or one with another engine, which a new confirmation replaces). Null: nothing left to start or to wait for.
 */
export function afterSend(
  prev: PictureRun | null,
  request: { model: string; at: number; items: PictureRun["items"] },
  answer: { started: readonly string[]; waiting: readonly string[] },
  failedBefore: (shotId: string) => string | null,
  now: number,
): PictureRun | null {
  const base = prev && prev.model === request.model ? prev : null;
  const sent = new Set(request.items.map((i) => i.id));
  const stillWaiting = new Set(answer.waiting);
  // what waited beside this request keeps its place; of what was sent, only what still waits stays
  const kept = (base?.items ?? []).filter((i) => !sent.has(i.id) || stillWaiting.has(i.id));
  const fresh = request.items.filter((i) => stillWaiting.has(i.id) && !kept.some((k) => k.id === i.id));
  const items = [...kept, ...fresh];
  const started = { ...(base?.started ?? {}) };
  for (const id of answer.started) started[id] = { before: failedBefore(id), at: now };
  const costs = { ...(base?.costs ?? {}) };
  for (const i of request.items) costs[i.id] = i.costUsd;
  if (items.length === 0 && Object.keys(started).length === 0) return null;
  return {
    model: request.model,
    at: base?.at ?? request.at,
    items,
    ...(Object.keys(started).length ? { started } : {}),
    ...(base?.again && Object.keys(base.again).length ? { again: base.again } : {}),
    costs,
    ...(base?.slow ? { slow: true } : {}),
    ...(base?.holdUntil ? { holdUntil: base.holdUntil } : {}),
    ...(base?.refusedInARow ? { refusedInARow: base.refusedInARow } : {}),
    ...(base?.paused ? { paused: true } : {}),
  };
}
