import { describe, expect, it } from "vitest";
import { emptyShot } from "../shot-defaults";
import { shotSchema, type Shot } from "../schemas";
import {
  applySplit,
  isSplitRequest,
  parseShotSplit,
  parseSplitPlan,
  partCode,
  splitBatches,
  splitInstruction,
  splitRequestMinMs,
  splitRequestScene,
  type SplitShotInput,
} from "../shot-split";

const SEAN = "11111111-1111-4111-8111-111111111111";
const DAICHI = "22222222-2222-4222-8222-222222222222";
const L1 = "33333333-3333-4333-8333-333333333331";
const L2 = "33333333-3333-4333-8333-333333333332";

const input = (over: Partial<SplitShotInput> = {}): SplitShotInput => ({
  id: "shot-13b",
  code: "13B",
  ms: 9000,
  shotSize: "medium",
  beat: "A teammate recovers the ball; Sean looks to the coach as Daichi tells him not to force the drive.",
  purpose: "",
  people: [
    { id: SEAN, name: "Sean (Slam Dunk style)" },
    { id: DAICHI, name: "Daichi Mori" },
  ],
  lines: [
    { id: L1, ref: "L1", speaker: "Daichi Mori", characterId: DAICHI, text: "Don't force it.", ms: 1800 },
    { id: L2, ref: "L2", speaker: "Sean", characterId: SEAN, text: "Got it.", ms: 900 },
  ],
  before: "13A: Sean loses the ball",
  after: "13C: the team resets",
  ...over,
});

describe("asking for splits", () => {
  it("names the scene, the count, the look and every line", () => {
    const { text, count } = splitInstruction("scene-13", "13", "drawn", [input()]);
    expect(count).toBe(1);
    expect(isSplitRequest(text, "scene-13")).toBe(true);
    expect(isSplitRequest(text, "scene-14")).toBe(false);
    expect(splitRequestScene(text)).toBe("scene-13");
    expect(text).toContain("cut like anime");
    expect(text).toContain("L1 Daichi Mori (1.8 s): Don't force it.");
    expect(text).toContain("Before: 13A: Sean loses the ball");
    expect(splitInstruction("scene-13", "13", "live", [input()]).text).toContain("film coverage");
  });

  it("tells the writer the engine's shortest clip, and remembers it", () => {
    const { text } = splitInstruction("scene-13", "13", "drawn", [input()], 4000);
    expect(text).toContain("no clip shorter than 4 s");
    expect(splitRequestMinMs(text)).toBe(4000);
    expect(splitRequestMinMs(splitInstruction("scene-13", "13", "drawn", [input()]).text)).toBe(2000);
  });

  it("splits a scene's shots into requests that each fit", () => {
    const many = Array.from({ length: 30 }, (_, i) => input({ id: `s${i}`, code: `${i}A`, beat: "x".repeat(300) }));
    const batches = splitBatches("scene-1", "1", "drawn", many);
    expect(batches.flat().map((s) => s.code)).toEqual(many.map((s) => s.code));
    for (const b of batches) expect(splitInstruction("scene-1", "1", "drawn", b).text).not.toBe("");
    expect(batches.length).toBeGreaterThan(1);
  });
});

describe("reading the answer", () => {
  it("reads parts, people by first name, and keeps each line whole and in order", () => {
    const r = parseShotSplit(
      [
        "Part 1 | wide | People: Sean | Lines: none | Shows: A teammate scoops up the loose ball.",
        "Part 2 | close-up | People: Daichi | Lines: L1 | Shows: Daichi warns Sean not to force it.",
        "Part 3 | close-up | People: none | Lines: L2 | Shows: Sean nods, breathing hard.",
      ].join("\n"),
      input(),
    );
    expect(r.kind).toBe("split");
    if (r.kind !== "split") return;
    expect(r.parts.map((p) => p.lineIds)).toEqual([[], [L1], [L2]]);
    expect(r.parts[0]!.characterIds).toEqual([SEAN]);
    expect(r.parts[1]!.characterIds).toEqual([DAICHI]);
    // Sean speaks L2, so he is in the part that carries it even though the answer said "none"
    expect(r.parts[2]!.characterIds).toEqual([SEAN]);
    expect(r.parts[1]!.shotSize).toBe("close-up");
  });

  it("refuses lines out of order, missing, doubled or unknown", () => {
    const at = (lines: [string, string]) =>
      parseShotSplit(
        `Part 1 | medium | People: Sean | Lines: ${lines[0]} | Shows: one.\nPart 2 | medium | People: Sean | Lines: ${lines[1]} | Shows: two.`,
        input(),
      ).kind;
    expect(at(["L2", "L1"])).toBe("problem");
    expect(at(["L1", "none"])).toBe("problem");
    expect(at(["L1, L2", "L2"])).toBe("problem");
    expect(at(["L1", "L2, L7"])).toBe("problem");
    expect(at(["L1", "L2"])).toBe("split");
  });

  it("keeps a shot whole when asked, and reports shots the answer skipped", () => {
    const plan = parseSplitPlan(
      [{ title: "Shot 13B", detail: "Keep whole" }],
      [input(), input({ id: "x", code: "13C", lines: [] })],
    );
    expect(plan.kept).toEqual(["13B"]);
    expect(plan.problems).toEqual([{ code: "13C", why: "the answer said nothing about it" }]);
    expect(parseShotSplit("Part 1 | wide | People: Sean | Lines: L1, L2 | Shows: all of it.", input()).kind).toBe(
      "problem",
    );
  });
});

describe("applying a split", () => {
  const P = "44444444-4444-4444-8444-444444444444";
  const shot = (code: string, order: number, over: Partial<Shot> = {}): Shot =>
    shotSchema.parse({
      ...emptyShot({ id: `${code}-id`, projectId: P, episodeId: P, sceneId: P, shotCode: code, title: code, order }),
      ...over,
    });

  it("makes the original part 1, adds parts after it, and moves later shots down", () => {
    const a = shot("13A", 0);
    const b = shot("13B", 1, {
      characters: [SEAN, DAICHI].map((characterId) => ({
        characterId,
        lookId: null,
        performanceNotes: "",
        expression: "",
        posture: "",
        gestures: "",
        physicalInteractions: "",
      })),
      audio: { ...a.audio, dialogueLineIds: [L1, L2] },
    });
    const c = shot("13C", 2, { continuity: { ...a.continuity, previousShotId: "13B-id" } });
    b.continuity.previousShotId = "13A-id";
    b.composition.shotSize = "medium";
    b.composition.framing = "Medium two-shot";
    let n = 0;
    const out = applySplit(
      b,
      {
        shotId: b.id,
        code: "13B",
        parts: [
          { beat: "Ball recovered.", shotSize: "medium", characterIds: [SEAN], lineIds: [] },
          { beat: "Daichi warns him.", shotSize: "close-up", characterIds: [DAICHI], lineIds: [L1] },
          { beat: "Sean nods.", shotSize: "close-up", characterIds: [SEAN], lineIds: [L2] },
        ],
      },
      [a, b, c],
      { newId: () => `new-${++n}`, now: "2026-12-06T00:00:00.000Z", lengthOf: (p) => (p.audio.dialogueLineIds.length ? 3000 : 4000) },
    );
    const byCode = new Map(out.map((s) => [s.shotCode, s]));
    expect([...byCode.keys()]).toEqual(["13B", "13B-2", "13B-3", "13C"]);
    expect(byCode.get("13B")!.id).toBe("13B-id");
    expect(out.map((s) => s.order)).toEqual([1, 2, 3, 4]);
    expect(byCode.get("13B-2")!.continuity.previousShotId).toBe("13B-id");
    expect(byCode.get("13B-3")!.continuity.previousShotId).toBe("new-1");
    expect(byCode.get("13C")!.continuity.previousShotId).toBe("new-2");
    expect(byCode.get("13B")!.continuity.previousShotId).toBe("13A-id");
    expect(byCode.get("13B-2")!.audio.dialogueLineIds).toEqual([L1]);
    expect(byCode.get("13B-2")!.characters.map((x) => x.characterId)).toEqual([DAICHI]);
    expect(byCode.get("13B")!.composition.framing).toBe("Medium two-shot");
    expect(byCode.get("13B-2")!.composition.framing).toBe("");
    expect(byCode.get("13B-2")!.generation.splitFrom).toEqual({ shotId: "13B-id", part: 2, of: 3 });
    expect(byCode.get("13B")!.targetDurationMs).toBe(4000);
    expect(byCode.get("13B-3")!.targetDurationMs).toBe(3000);
    for (const s of out) expect(() => shotSchema.parse(s)).not.toThrow();
  });

  it("never reuses a code the scene already has", () => {
    expect(partCode("13B", 1, new Set())).toBe("13B");
    expect(partCode("13B", 2, new Set(["13B-2"]))).toBe("13B-2b");
  });
});
