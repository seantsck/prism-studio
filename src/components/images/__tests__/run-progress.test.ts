import { describe, expect, it } from "vitest";
import { tallyRun, type ItemState } from "../run-progress";

/** One bar for a batch (docs/run-progress.md): done, being made, waiting, failed. */
describe("run progress", () => {
  const run = { ids: ["a", "b", "c", "d", "e"], at: 1_000 };
  const state: Record<string, ItemState> = {
    a: { working: true, waiting: false, failed: false },
    b: { working: false, waiting: true, failed: false },
    c: { working: false, waiting: false, failed: true },
    d: { working: false, waiting: false, failed: false },
  };
  const of = (id: string) => state[id] ?? null;

  it("counts each part; an item gone counts as done", () => {
    const seen = new Set(["c", "d"]);
    expect(tallyRun(run, 60_000, seen, of)).toEqual({ total: 5, done: 2, working: 1, waiting: 1, failed: 1 });
    expect(seen.has("a")).toBe(true);
  });

  it("just asked for and not seen being made yet: being made, never done or failed", () => {
    expect(tallyRun(run, 2_000, new Set(), of)).toEqual({
      total: 5,
      done: 1,
      working: 3,
      waiting: 1,
      failed: 0,
    });
    // later, unseen items are taken at their word
    expect(tallyRun(run, 60_000, new Set(), of)).toEqual({
      total: 5,
      done: 2,
      working: 1,
      waiting: 1,
      failed: 1,
    });
    expect(tallyRun({ ids: [], at: 0 }, 0, new Set(), of)).toBeNull();
  });
});
