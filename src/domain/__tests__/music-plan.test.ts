import { describe, expect, it } from "vitest";
import {
  isMusicPlanRequest,
  musicPlanInstruction,
  parseMusicPlan,
  parseSceneMusic,
  type MusicPlanScene,
} from "../music-plan";

const scenes = (lengths: number[]): MusicPlanScene[] =>
  lengths.map((ms, i) => ({ id: `s${i + 1}`, number: String(i + 1), heading: `INT. ROOM ${i + 1} - DAY`, ms }));
const fallback = (id: string) => `default for ${id}`;

describe("music plan", () => {
  it("asks for a style idea plus one per scene, marked for its episode", () => {
    const { text, count } = musicPlanInstruction("ep-9", scenes([30_000, 40_000]));
    expect(count).toBe(3);
    expect(text).toMatch(/Give exactly 3 ideas/);
    expect(text).toContain("- Scene 1: INT. ROOM 1 - DAY (0:30)");
    expect(isMusicPlanRequest(text, "ep-9")).toBe(true);
    expect(isMusicPlanRequest(text, "ep-1")).toBe(false);
  });

  it("drops the headings before giving up when the scenes do not fit", () => {
    const many = scenes(Array.from({ length: 60 }, () => 10_000)).map((s) => ({ ...s, heading: "X".repeat(60) }));
    const { text } = musicPlanInstruction("ep", many);
    expect(text).toContain("- Scene 1 (0:10)");
    expect(text.length).toBeLessThanOrEqual(4000);
  });

  it("reads the three kinds of scene line, as models write them", () => {
    expect(parseSceneMusic("**Music:** new | **Mood:** tense drums")).toEqual({ kind: "new", mood: "tense drums" });
    expect(parseSceneMusic("- Music: continues")).toEqual({ kind: "continues", mood: "" });
    expect(parseSceneMusic("Music: none")).toEqual({ kind: "none" });
    expect(parseSceneMusic("nonsense")).toBeNull();
  });

  it("joins carried-on scenes into one run, starts again after silence, keeps the style", () => {
    const plan = parseMusicPlan(
      [
        { title: "Style", detail: "Style: guitar and synth brass" },
        { title: "Scene 1", detail: "Music: new | Mood: bright morning" },
        { title: "Scene 2", detail: "Music: continues" },
        { title: "Scene 3", detail: "Music: none" },
        { title: "Scene 4", detail: "Music: continues" },
        { title: "Scene 5", detail: "Music: new | Mood: big game. No vocals." },
      ],
      scenes([30_000, 30_000, 30_000, 30_000, 30_000]),
      fallback,
    );
    expect(plan.style).toBe("guitar and synth brass");
    expect(plan.pieces.map((p) => [p.fromId, p.throughId, p.numbers, p.text])).toEqual([
      ["s1", "s2", ["1", "2"], "bright morning. No vocals."],
      // a "continues" after silence has no piece to carry on: a new one, with the last mood said
      ["s4", null, ["4"], "bright morning. No vocals."],
      ["s5", null, ["5"], "big game. No vocals."],
    ]);
    expect(plan.silent).toEqual([{ id: "s3", number: "3" }]);
    expect(plan.unplanned).toEqual([]);
  });

  it("never lets a run pass the longest piece: the same mood starts again", () => {
    const plan = parseMusicPlan(
      [
        { title: "Scene 1", detail: "Music: new | Mood: calm" },
        { title: "Scene 2", detail: "Music: continues" },
        { title: "Scene 3", detail: "Music: continues" },
      ],
      scenes([120_000, 120_000, 120_000]),
      fallback,
    );
    expect(plan.pieces.map((p) => [p.numbers, p.split])).toEqual([
      [["1", "2"], false],
      [["3"], true],
    ]);
    expect(plan.pieces[1]!.text).toBe(plan.pieces[0]!.text);
  });

  it("leaves scenes it said nothing about, and uses the scene's own words for a piece with no mood", () => {
    const plan = parseMusicPlan(
      [
        { title: "Scene 1", detail: "Music: new" },
        { title: "Scene 9", detail: "Music: new | Mood: not a scene here" },
      ],
      scenes([10_000, 10_000]),
      fallback,
    );
    expect(plan.pieces.map((p) => p.text)).toEqual(["default for s1"]);
    expect(plan.unplanned).toEqual(["2"]);
  });
});
