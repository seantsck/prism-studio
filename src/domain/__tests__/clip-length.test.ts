import { describe, expect, it } from "vitest";
import { clipLengthFor, estimateLineMs, lengthsOf, SILENT_MS, spokenLength } from "../clip-length";
import type { PerformanceTake } from "../schemas";

const caps = (o: Partial<{ min: number; max: number; step: number | null; allowed: number[] | null }>) =>
  ({
    minDurationMs: o.min ?? 2000,
    maxDurationMs: o.max ?? 10_000,
    durationStepMs: o.step === undefined ? 1000 : o.step,
    allowedDurationsMs: o.allowed ?? null,
  }) as never;
const turbo = caps({}); // 2–10 s, whole seconds
const veo = caps({ min: 4000, max: 8000, step: null, allowed: [4000, 6000, 8000] });
const audio = (ids: string[]) => ({
  dialogueLineIds: ids,
  preRollMs: 0,
  postRollMs: 0,
  interLineGapMs: 300,
  ambience: "",
  foley: "",
  musicCue: "",
  silenceRequirements: "",
});
const take = (lineId: string, durationMs: number | null, selected = true) =>
  ({ dialogueLineId: lineId, durationMs, selected, archived: false }) as unknown as PerformanceTake;

describe("clip length", () => {
  it("estimates a line not recorded yet from its words: Japanese about 6 characters a second", () => {
    expect(estimateLineMs("おはようございます")).toBe(9 * 170);
    expect(estimateLineMs("Hi.")).toBe(800); // never shorter than 0.8 s
    expect(estimateLineMs("Good morning, everyone here")).toBe(24 * 70);
  });

  it("a Shot's lines: recorded takes when every line has one, else estimated", () => {
    const lines = [
      { id: "a", originalText: "おはよう" },
      { id: "b", originalText: "行こう" },
    ];
    expect(spokenLength({ audio: audio([]) }, lines, [])).toBeNull();
    expect(spokenLength({ audio: audio(["a", "b"]) }, lines, [take("a", 1200), take("b", 900)])).toEqual({
      ms: 1200 + 300 + 900,
      source: "voices",
    });
    // b not recorded: estimated from its words
    expect(
      spokenLength({ audio: audio(["a", "b"]) }, lines, [take("a", 1200), take("b", 900, false)]),
    ).toEqual({
      ms: 1200 + 300 + 800, // a short line is never under 0.8 s
      source: "estimated",
    });
  });

  it("rounds up to a length the engine makes; keeps a length the creator set; silent shots get 4 s", () => {
    const shot = (targetDurationMs: number | null) => ({ targetDurationMs, audio: audio(["a"]) });
    expect(clipLengthFor(shot(null), { ms: 3200, source: "voices" }, turbo)).toEqual({
      ms: 4000,
      source: "voices",
      tooLong: false,
    });
    expect(clipLengthFor(shot(null), { ms: 4100, source: "estimated" }, veo)).toMatchObject({ ms: 6000 });
    expect(clipLengthFor(shot(null), null, turbo)).toEqual({
      ms: SILENT_MS,
      source: "silent",
      tooLong: false,
    });
    // a length set on the shot is kept, rounded UP to one the engine makes (never cut shorter)
    expect(clipLengthFor(shot(7000), { ms: 2000, source: "voices" }, turbo)).toEqual({
      ms: 7000,
      source: "set",
      tooLong: false,
    });
    expect(clipLengthFor(shot(7000), { ms: 2000, source: "voices" }, veo)).toMatchObject({
      ms: 8000,
      source: "set",
    });
    // more is said than the longest clip: the longest, flagged
    expect(clipLengthFor(shot(null), { ms: 12_400, source: "voices" }, turbo)).toEqual({
      ms: 10_000,
      source: "voices",
      tooLong: true,
    });
  });

  it("a shot with lines is never shorter than 2 s", () => {
    expect(
      clipLengthFor({ targetDurationMs: null, audio: audio(["a"]) }, { ms: 700, source: "voices" }, turbo),
    ).toMatchObject({ ms: 2000 });
  });

  it("whole seconds are preferred where an engine also makes half seconds", () => {
    const half = caps({ min: 1000, max: 12_000, step: 500 });
    expect(lengthsOf(half).slice(0, 3)).toEqual([1000, 1500, 2000]);
    expect(
      clipLengthFor({ targetDurationMs: null, audio: audio(["a"]) }, { ms: 4200, source: "voices" }, half),
    ).toMatchObject({ ms: 5000 });
  });
});
