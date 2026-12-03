import { describe, expect, it } from "vitest";
import { clipLengthFor } from "../clip-length";
import { actionsIn, framingMs, storyLengthFor } from "../story-length";

/** Shot lengths from the story (docs/story-lengths.md). */
const shot = (storyBeat: string, shotSize = "medium", movement = "Static", dramaticPurpose = "") =>
  ({
    storyBeat,
    dramaticPurpose,
    composition: { shotSize, movement },
    action: { beats: [] },
  }) as unknown as Parameters<typeof storyLengthFor>[0];

describe("story lengths", () => {
  it("a wide view that sets the place holds longer than a quick close-up", () => {
    expect(
      storyLengthFor(
        shot("The team runs a half-court set at game speed.", "wide", "Static", "Establish the gym."),
        null,
      ),
    ).toEqual({
      ms: 6000,
      why: "a wide view, sets the place",
      tooMuch: false,
    });
    expect(storyLengthFor(shot("Her eyes narrow.", "close up"), null)).toMatchObject({
      ms: 3000,
      why: "a close-up",
    });
    expect(storyLengthFor(shot("The crown drawn over DREAM.", "insert"), null)).toMatchObject({ ms: 3000 });
    expect(framingMs("extreme wide").ms).toBe(6000);
  });

  it("each thing that happens gets about two seconds; the camera moving adds one", () => {
    expect(actionsIn(shot("He catches the pass securely, takes one step, and lays the ball in."))).toBe(3);
    expect(actionsIn(shot("The players look Sean over; he returns the ball to the passer."))).toBe(2);
    expect(actionsIn(shot("Yumeko stops to study the poster, then smooths its curled corner flat."))).toBe(2);
    expect(
      storyLengthFor(
        shot("He catches the pass, takes one step, and lays the ball in.", "full", "Slow push in"),
        null,
      ),
    ).toEqual({
      ms: 7000,
      why: "3 actions, the camera moves",
      tooMuch: false,
    });
  });

  it("too much for one clip is said, and held to the longest clip", () => {
    const busy = shot(
      "Sean advances, draws a defender and passes for a score; on the next possession he drives, spins, and loses the ball.",
      "wide",
      "Static",
      "Establish the gym.",
    );
    expect(storyLengthFor(busy, null)).toMatchObject({ ms: 10_000, tooMuch: true });
  });

  it("a shot with lines keeps them, with a breath before and after", () => {
    expect(storyLengthFor(shot("x", "wide"), { ms: 3200, source: "voices" })).toEqual({
      ms: 5000,
      why: "its lines, with a breath around them",
      tooMuch: false,
    });
    expect(storyLengthFor(shot("x"), { ms: 600, source: "estimated" })).toMatchObject({ ms: 2000 });
    expect(storyLengthFor(shot("x"), { ms: 9800, source: "voices" })).toMatchObject({
      ms: 10_000,
      tooMuch: true,
    });
  });

  it("a set length is rounded UP to one the engine makes, never down", () => {
    const veo = {
      minDurationMs: 4000,
      maxDurationMs: 8000,
      durationStepMs: null,
      allowedDurationsMs: [4000, 6000, 8000],
    };
    const s = (ms: number) => ({ targetDurationMs: ms, audio: { dialogueLineIds: [] } }) as never;
    expect(clipLengthFor(s(5000), null, veo as never)).toEqual({ ms: 6000, source: "set", tooLong: false });
    expect(clipLengthFor(s(4000), null, veo as never)).toEqual({ ms: 4000, source: "set", tooLong: false });
    // longer than the engine makes: back to the automatic rule
    expect(clipLengthFor(s(9000), null, veo as never)).toMatchObject({ ms: 4000, source: "silent" });
  });
});
