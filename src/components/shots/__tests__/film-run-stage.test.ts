import { describe, expect, it } from "vitest";
import type { ClipShot } from "@/server/episode-clips";
import { filmRunStage } from "../film-run-stage";

/** The Film bar counts THIS run: an old failure or stop is not this run's result. */
const RUN_AT = Date.parse("2026-12-04T00:29:00Z");
const shot = (over: Partial<ClipShot>): ClipShot =>
  ({
    id: "s",
    clip: null,
    making: false,
    finishing: false,
    problem: null,
    hasLines: false,
    recorded: true,
    approved: true,
    failed: null,
    stopped: false,
    lastTryAt: null,
    ...over,
  }) as unknown as ClipShot;
const run = (over: Partial<Parameters<typeof filmRunStage>[1]> = {}) => ({
  notStarted: {},
  runAt: RUN_AT,
  ...over,
});

describe("a shot's stage in this run", () => {
  it("a failure or stop from before the run is not this run's: about to start, or waiting its turn", () => {
    const old = { lastTryAt: "2026-12-03T14:57:00Z" };
    expect(filmRunStage(shot({ ...old, failed: "The last try did not finish." }), run())).toBe("sending");
    expect(filmRunStage(shot({ ...old, stopped: true }), run())).toBe("sending");
    // on the server's waiting list: a waiting job is a try in flight, so the old failure is no longer the newest
    expect(filmRunStage(shot({ ...old, making: true, waiting: true }), run())).toBe("waiting");
  });

  it("a failure in this run is a failure; a shot the server would not start says so", () => {
    expect(filmRunStage(shot({ lastTryAt: "2026-12-04T00:31:00Z", failed: "x" }), run())).toBe("failed");
    expect(filmRunStage(shot({ lastTryAt: "2026-12-04T00:31:00Z", stopped: true }), run())).toBe("stopped");
    expect(filmRunStage(shot({ failed: "x" }), run({ notStarted: { s: "no picture" } }))).toBe("notStarted");
  });

  it("filming, waiting and filmed are what the server says", () => {
    expect(filmRunStage(shot({ making: true }), run())).toBe("making");
    expect(filmRunStage(shot({ making: true, queued: true, waiting: true }), run())).toBe("waiting");
    expect(filmRunStage(shot({ clip: { outOfDate: false } as never }), run())).toBe("clip");
  });
});
