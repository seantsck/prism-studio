import { describe, expect, it } from "vitest";
import {
  afterSend,
  COOL_DOWN_MS,
  nextToSend,
  PAUSE_AFTER,
  PUT_BACK_MAX,
  resumeRun,
  runPace,
  settleRun,
  UNSEEN_MS,
  type PictureRun,
  type RunShot,
} from "@/domain/picture-run";

/**
 * A run of pictures and an engine that turns requests away for a while. What matters: nothing more is pushed at the
 * engine while it is refusing, a picture it turned away is made again without the creator pressing anything, and
 * nothing is ever sent for more than it was confirmed at.
 */
const MODEL = "openai-image/gpt-image-2.5-flare";
const T0 = 1_000_000;
const shot = (id: string, over: Partial<RunShot> = {}): RunShot => ({
  id,
  making: false,
  done: false,
  failedTry: null,
  refused: false,
  ...over,
});
const run = (over: Partial<PictureRun> = {}): PictureRun => ({
  model: MODEL,
  at: T0,
  items: [
    { id: "b", costUsd: 0.2 },
    { id: "c", costUsd: 0.3 },
  ],
  ...over,
});
const none = () => null;

describe("after a request is answered", () => {
  it("what started is watched and no longer waits; what still waits keeps its place; the costs confirmed are kept", () => {
    const request = {
      model: MODEL,
      at: T0,
      items: [
        { id: "a", costUsd: 0.1 },
        { id: "b", costUsd: 0.2 },
        { id: "c", costUsd: 0.3 },
      ],
    };
    const next = afterSend(null, request, { started: ["a"], waiting: ["b", "c"] }, none, T0 + 5);
    expect(next).toEqual({
      model: MODEL,
      at: T0,
      items: [
        { id: "b", costUsd: 0.2 },
        { id: "c", costUsd: 0.3 },
      ],
      started: { a: { before: null, at: T0 + 5 } },
      costs: { a: 0.1, b: 0.2, c: 0.3 },
    });
  });

  it("remembers the failed try a Shot already had, so that one is never taken for this run's", () => {
    const next = afterSend(
      null,
      { model: MODEL, at: T0, items: [{ id: "a", costUsd: 0.1 }] },
      { started: ["a"], waiting: [] },
      (id) => (id === "a" ? "try-old" : null),
      T0,
    );
    expect(next?.started).toEqual({ a: { before: "try-old", at: T0 } });
  });

  it("a Shot that was skipped (it cannot be made after all) leaves the run; with nothing left the run is over", () => {
    const request = { model: MODEL, at: T0, items: [{ id: "a", costUsd: 0.1 }] };
    expect(afterSend(null, request, { started: [], waiting: [] }, none, T0)).toBeNull();
  });

  it("one Shot sent from a longer queue: the others keep their order, and the run keeps its pace and its counts", () => {
    const prev = run({
      items: [
        { id: "a", costUsd: 0.1 },
        { id: "b", costUsd: 0.2 },
        { id: "c", costUsd: 0.3 },
      ],
      slow: true,
      again: { a: 1 },
      costs: { a: 0.1, b: 0.2, c: 0.3 },
    });
    const sentOne = { model: MODEL, at: T0, items: [{ id: "a", costUsd: 0.1 }] };
    // it started
    expect(afterSend(prev, sentOne, { started: ["a"], waiting: [] }, none, T0 + 9)).toMatchObject({
      items: [
        { id: "b", costUsd: 0.2 },
        { id: "c", costUsd: 0.3 },
      ],
      started: { a: { before: null, at: T0 + 9 } },
      slow: true,
      again: { a: 1 },
    });
    // no slot for it after all: it stays first in line
    expect(
      afterSend(prev, sentOne, { started: [], waiting: ["a"] }, none, T0 + 9)?.items.map((i) => i.id),
    ).toEqual(["a", "b", "c"]);
  });

  it("a new confirmation with the same engine joins the queue behind what waits; another engine replaces it", () => {
    const prev = run({ at: T0 });
    const more = { model: MODEL, at: T0 + 500, items: [{ id: "d", costUsd: 0.4 }] };
    const joined = afterSend(prev, more, { started: [], waiting: ["d"] }, none, T0 + 501)!;
    expect(joined.items.map((i) => i.id)).toEqual(["b", "c", "d"]);
    expect(joined.at).toBe(T0);
    const other = { model: "mock/mock-image-1", at: T0 + 500, items: [{ id: "d", costUsd: 0 }] };
    const replaced = afterSend(prev, other, { started: [], waiting: ["d"] }, none, T0 + 501)!;
    expect(replaced).toMatchObject({
      model: "mock/mock-image-1",
      at: T0 + 500,
      items: [{ id: "d", costUsd: 0 }],
    });
    expect(replaced.costs).toEqual({ d: 0 });
  });
});

describe("what a new read of the Shots means for the run", () => {
  const watching = (over: Partial<PictureRun> = {}) =>
    run({ started: { a: { before: null, at: T0 } }, costs: { a: 0.1, b: 0.2, c: 0.3 }, ...over });

  it("nothing changed: the very same run comes back (the page then has nothing to store or to draw again)", () => {
    const r = watching();
    const read = { shots: [shot("a", { making: true }), shot("b"), shot("c")], refusing: 0, now: T0 + 4000 };
    const out = settleRun(r, read);
    expect(out.run).toBe(r);
    expect(out.putBack).toEqual([]);
    expect(out.gaveUp).toEqual([]);
  });

  it("a picture that is made is settled; when nothing waits and nothing is watched, the run is over", () => {
    const r = watching();
    expect(settleRun(r, { shots: [shot("a", { done: true })], refusing: 0, now: T0 + 4000 }).run).toEqual({
      model: MODEL,
      at: T0,
      items: r.items,
      costs: r.costs,
    });
    const last = watching({ items: [] });
    expect(
      settleRun(last, { shots: [shot("a", { done: true })], refusing: 0, now: T0 + 4000 }).run,
    ).toBeNull();
  });

  it("a picture the engine turned away goes back to the end of the queue at the cost it was confirmed at, and the run slows down and holds", () => {
    const now = T0 + 120_000;
    const out = settleRun(watching(), {
      shots: [shot("a", { failedTry: "try-1", refused: true })],
      refusing: 0,
      now,
    });
    expect(out.putBack).toEqual(["a"]);
    expect(out.gaveUp).toEqual([]);
    expect(out.run).toEqual({
      model: MODEL,
      at: T0,
      items: [
        { id: "b", costUsd: 0.2 },
        { id: "c", costUsd: 0.3 },
        { id: "a", costUsd: 0.1 },
      ],
      again: { a: 1 },
      costs: { a: 0.1, b: 0.2, c: 0.3 },
      slow: true,
      holdUntil: now + COOL_DOWN_MS,
      refusedInARow: 1,
    });
  });

  it(`each picture turned away in a row doubles the wait; after ${PAUSE_AFTER} in a row the run stops trying, and keeps its queue`, () => {
    let r: PictureRun = watching({ items: [] });
    const turnedAway = (id: string, tryId: string, now: number) => {
      r = { ...r, started: { [id]: { before: null, at: now - 1000 } }, costs: { a: 0.1, b: 0.2, c: 0.3 } };
      r = settleRun(r, { shots: [shot(id, { failedTry: tryId, refused: true })], refusing: 0, now }).run!;
      return r;
    };
    expect(turnedAway("a", "t1", T0 + 10_000)).toMatchObject({
      refusedInARow: 1,
      holdUntil: T0 + 10_000 + COOL_DOWN_MS,
    });
    expect(r.paused).toBeUndefined();
    expect(turnedAway("b", "t2", T0 + 200_000)).toMatchObject({
      refusedInARow: 2,
      holdUntil: T0 + 200_000 + 2 * COOL_DOWN_MS,
    });
    expect(r.paused).toBeUndefined();
    expect(turnedAway("c", "t3", T0 + 500_000)).toMatchObject({ refusedInARow: 3, paused: true });
    // everything it was asked to make is still in the queue, each at the cost it was confirmed at
    expect(r.items).toEqual([
      { id: "a", costUsd: 0.1 },
      { id: "b", costUsd: 0.2 },
      { id: "c", costUsd: 0.3 },
    ]);
    // nothing is started while it is stopped, whatever the hold and the slots say
    expect(nextToSend(r, { activeInProject: 0, atOnce: 3, refusing: 0, now: T0 + 9_000_000 })).toEqual({
      send: null,
      wait: "paused",
    });
    expect(runPace(r, 0)).toBe("paused");
    expect(runPace(r, 1)).toBe("paused");
    // the creator says to try again: it goes on at once, one picture at a time, counting from nothing
    const again = resumeRun(r);
    expect(again).toMatchObject({ slow: true, items: r.items, again: r.again, costs: r.costs });
    expect(again.paused).toBeUndefined();
    expect(again.refusedInARow).toBeUndefined();
    expect(again.holdUntil).toBeUndefined();
    expect(nextToSend(again, { activeInProject: 0, atOnce: 3, refusing: 0, now: T0 + 500_001 })).toEqual({
      send: [{ id: "a", costUsd: 0.1 }],
    });
  });

  it("a picture that is made in between starts the count again: only a run of refusals stops the run", () => {
    const twice = watching({ refusedInARow: 2, slow: true, items: [{ id: "b", costUsd: 0.2 }] });
    const made = settleRun(twice, { shots: [shot("a", { done: true })], refusing: 0, now: T0 + 9000 }).run!;
    expect(made.refusedInARow).toBeUndefined();
    expect(made.paused).toBeUndefined();
    // the next refusal is the first again
    const next = settleRun(
      { ...made, started: { b: { before: null, at: T0 + 9000 } }, items: [] },
      { shots: [shot("b", { failedTry: "t9", refused: true })], refusing: 0, now: T0 + 20_000 },
    ).run!;
    expect(next).toMatchObject({ refusedInARow: 1, holdUntil: T0 + 20_000 + COOL_DOWN_MS });
    expect(next.paused).toBeUndefined();
  });

  it("the failed try a Shot already had before the run started it is not this run's: it is still being waited for", () => {
    const r = watching({ started: { a: { before: "try-old", at: T0 } } });
    // the read is a moment behind: it still shows the old failure, and not yet the picture being made
    const stale = {
      shots: [shot("a", { failedTry: "try-old", refused: true })],
      refusing: 0,
      now: T0 + 3000,
    };
    expect(settleRun(r, stale)).toEqual({ run: r, putBack: [], gaveUp: [] });
    // the new try is turned away too: that one is this run's
    const fresh = {
      shots: [shot("a", { failedTry: "try-new", refused: true })],
      refusing: 0,
      now: T0 + 130_000,
    };
    expect(settleRun(r, fresh).putBack).toEqual(["a"]);
  });

  it("a picture that failed for another reason is left as failed: it is not made again by itself", () => {
    const out = settleRun(watching(), {
      shots: [shot("a", { failedTry: "try-1", refused: false })],
      refusing: 0,
      now: T0 + 9000,
    });
    expect(out).toMatchObject({ putBack: [], gaveUp: [] });
    expect(out.run).toEqual({ model: MODEL, at: T0, items: run().items, costs: watching().costs });
  });

  it(`a Shot is put back ${PUT_BACK_MAX} times at most; after that it is left as not made`, () => {
    const r = watching({ again: { a: PUT_BACK_MAX } });
    const out = settleRun(r, {
      shots: [shot("a", { failedTry: "try-9", refused: true })],
      refusing: 0,
      now: T0 + 9000,
    });
    expect(out.putBack).toEqual([]);
    expect(out.gaveUp).toEqual(["a"]);
    expect(out.run?.items.map((i) => i.id)).toEqual(["b", "c"]);
    // the engine did turn it away: the rest of the run still slows down and holds
    expect(out.run).toMatchObject({ slow: true, holdUntil: T0 + 9000 + COOL_DOWN_MS, refusedInARow: 1 });
  });

  it("a Shot whose confirmed cost is not known is never sent again on a guess", () => {
    const r = watching({ costs: { b: 0.2 } });
    const out = settleRun(r, {
      shots: [shot("a", { failedTry: "try-1", refused: true })],
      refusing: 0,
      now: T0 + 9000,
    });
    expect(out.putBack).toEqual([]);
    expect(out.gaveUp).toEqual(["a"]);
  });

  it("while the engine is turning a picture of the project away, the run slows down and the hold moves on with every read", () => {
    const r = watching();
    const first = settleRun(r, { shots: [shot("a", { making: true })], refusing: 1, now: T0 + 4000 }).run!;
    expect(first).toMatchObject({ slow: true, holdUntil: T0 + 4000 + COOL_DOWN_MS });
    const second = settleRun(first, {
      shots: [shot("a", { making: true })],
      refusing: 1,
      now: T0 + 8000,
    }).run!;
    expect(second.holdUntil).toBe(T0 + 8000 + COOL_DOWN_MS);
    // it got through on a later try: the hold runs out, the run stays slow
    const made = settleRun(second, {
      shots: [shot("a", { done: true })],
      refusing: 0,
      now: T0 + 12_000,
    }).run!;
    expect(made).toMatchObject({ slow: true, holdUntil: T0 + 8000 + COOL_DOWN_MS });
    const later = settleRun(made, { shots: [], refusing: 0, now: T0 + 8000 + COOL_DOWN_MS }).run!;
    expect(later.slow).toBe(true);
    expect(later.holdUntil).toBeUndefined();
  });

  it("a picture that is neither being made, made nor failed is waited for a while (the read can be behind), then let go", () => {
    const r = watching();
    const unseen = (now: number) => settleRun(r, { shots: [shot("a")], refusing: 0, now });
    expect(unseen(T0 + UNSEEN_MS - 1).run).toBe(r);
    expect(unseen(T0 + UNSEEN_MS).run?.started).toBeUndefined();
    // a Shot that is gone from the Episode is let go at once
    expect(settleRun(r, { shots: [], refusing: 0, now: T0 + 1 }).run?.started).toBeUndefined();
  });
});

describe("what is started next", () => {
  const at = (over: Partial<Parameters<typeof nextToSend>[1]> = {}) => ({
    activeInProject: 0,
    atOnce: 3,
    refusing: 0,
    now: T0 + 1000,
    ...over,
  });

  it("an ordinary run sends everything that waits while the project has a free slot (the server starts what fits)", () => {
    expect(nextToSend(run(), at({ activeInProject: 2 }))).toEqual({ send: run().items });
    expect(nextToSend(run(), at({ activeInProject: 3 }))).toEqual({ send: null, wait: "slots" });
    expect(nextToSend(run({ items: [] }), at())).toEqual({ send: null, wait: "nothing" });
  });

  it("nothing is started while the engine is turning a picture away, nor during the hold after it", () => {
    expect(nextToSend(run(), at({ refusing: 1 }))).toEqual({ send: null, wait: "refusing" });
    const held = run({ slow: true, holdUntil: T0 + 5000 });
    expect(nextToSend(held, at({ now: T0 + 4999 }))).toEqual({ send: null, wait: "hold" });
    expect(nextToSend(held, at({ now: T0 + 5000 }))).toEqual({ send: [{ id: "b", costUsd: 0.2 }] });
  });

  it("a slowed run sends one Shot, and only when nothing else of the project is being made", () => {
    const slow = run({ slow: true });
    expect(nextToSend(slow, at())).toEqual({ send: [{ id: "b", costUsd: 0.2 }] });
    expect(nextToSend(slow, at({ activeInProject: 1 }))).toEqual({ send: null, wait: "slots" });
    // nor while the picture it started itself is not settled, even if the page has not read of it yet
    const watching = run({ slow: true, started: { a: { before: null, at: T0 } } });
    expect(nextToSend(watching, at({ activeInProject: 0 }))).toEqual({ send: null, wait: "slots" });
    // an ordinary run is not held back by that: the project's slots decide
    expect(nextToSend(run({ started: { a: { before: null, at: T0 } } }), at({ activeInProject: 1 }))).toEqual(
      {
        send: run().items,
      },
    );
  });
});

describe("what the page says about the run's pace", () => {
  it("says nothing of an ordinary run, and names the engine's refusal, the hold after it, then the slower pace", () => {
    expect(runPace(null, 1)).toBeNull();
    expect(runPace(run(), 0)).toBeNull();
    expect(runPace(run(), 1)).toBe("refusing");
    expect(runPace(run({ slow: true, holdUntil: T0 + 5000 }), 1)).toBe("refusing");
    expect(runPace(run({ slow: true, holdUntil: T0 + 5000 }), 0)).toBe("hold");
    expect(runPace(run({ slow: true }), 0)).toBe("slow");
  });

  it("a run that stopped trying stays stopped through a request answered meanwhile", () => {
    const stopped = run({ slow: true, paused: true, refusedInARow: 3 });
    const next = afterSend(
      stopped,
      { model: MODEL, at: T0, items: [{ id: "b", costUsd: 0.2 }] },
      { started: [], waiting: ["b"] },
      none,
      T0 + 1,
    );
    expect(next).toMatchObject({ paused: true, refusedInARow: 3, slow: true });
  });
});
