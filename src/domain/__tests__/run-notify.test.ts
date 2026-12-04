import { describe, expect, it } from "vitest";
import { runMessage, runNews, STALL_MS, tallyRun, type RunJob } from "../run-notify";

const T0 = Date.parse("2026-12-04T03:00:00Z");
const job = (status: string, minutes: number): RunJob => ({
  status,
  createdAt: new Date(T0 - 60 * 60_000).toISOString(),
  startedAt: new Date(T0 + (minutes - 1) * 60_000).toISOString(),
  completedAt: ["succeeded", "failed", "cancelled"].includes(status)
    ? new Date(T0 + minutes * 60_000).toISOString()
    : null,
});

describe("what a run adds up to", () => {
  it("counts done, failed, stopped and what is left", () => {
    const t = tallyRun(5, [
      job("succeeded", 1),
      job("failed", 2),
      job("cancelled", 3),
      job("queued", 0),
      job("processing", 4),
    ]);
    expect(t).toMatchObject({ total: 5, done: 1, failed: 1, stopped: 1, left: 2 });
    expect(t.lastMoved).toBe(T0 + 3 * 60_000);
  });
});

describe("when the creator is told", () => {
  it("once every clip has finished", () => {
    const t = tallyRun(2, [job("succeeded", 1), job("failed", 2)]);
    expect(runNews(t, T0 + 3 * 60_000, null)).toEqual({ kind: "finished" });
  });
  it("when nothing has moved for a long while, and then not again for hours", () => {
    const t = tallyRun(2, [job("succeeded", 1), job("queued", 0)]);
    expect(runNews(t, T0 + 30 * 60_000, null)).toBeNull();
    const late = T0 + 60_000 + STALL_MS;
    expect(runNews(t, late, null)).toEqual({ kind: "stalled", minutes: 45 });
    expect(runNews(t, late + 60_000, new Date(late).toISOString())).toBeNull();
  });
});

describe("the words", () => {
  it("all done, or what failed and was stopped", () => {
    const ok = tallyRun(3, [job("succeeded", 1), job("succeeded", 2), job("succeeded", 3)]);
    expect(runMessage("Episode 1: filming", ok, { kind: "finished" })).toEqual({
      subject: "Episode 1: filming: all done",
      body: "3 shots of 3 filmed.",
    });
    const mixed = tallyRun(3, [job("succeeded", 1), job("failed", 2), job("cancelled", 3)]);
    expect(runMessage("Ep", mixed, { kind: "finished" }).subject).toBe("Ep: done, 1 failed, 1 stopped");
    expect(runMessage("Ep", mixed, { kind: "finished" }).body).toContain("Press Film again");
  });
});
