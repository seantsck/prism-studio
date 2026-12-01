import { describe, expect, it } from "vitest";
import { castMatcher } from "../episode-prep";
import { cueOf, parseScreenplay, renameCues, syncScript } from "../script";
import { castGroups, castInstruction, isCastRequest, parseCastIdeas } from "../supporting-cast";
import type { Character, DialogueLine, Episode, ProjectData, Scene } from "../schemas";
import { LIMITS } from "../story/writing";

const P = "00000000-0000-4000-8000-0000000000aa";
const ep = (id: string, number: number) => ({ id, number }) as unknown as Episode;
const character = (id: string, name: string, partSize: "lead" | "supporting" | null = null) =>
  ({ id, name, partSize, trashedAt: null, description: "", physicalDescription: "" }) as unknown as Character;
const scene = (id: string, episodeId: string, slugline: string) =>
  ({ id, episodeId, slugline, characterIds: [] }) as unknown as Scene;
let n = 0;
const line = (episodeId: string, sceneId: string, speakerLabel: string, characterId: string | null = null) =>
  ({
    id: `l${n++}`,
    episodeId,
    sceneId,
    speakerLabel,
    characterId,
    originalText: `t${n}`,
    order: n,
  }) as unknown as DialogueLine;

const sean = character("c-sean", "Sean (Slam Dunk style)", "lead");
const yumeko = character("c-yumeko", "Yumeko", "lead");
const teammate = character("c-team", "Teammate", "supporting");
const data = {
  project: { id: P },
  bible: { premise: "" },
  characters: [sean, yumeko, teammate],
  episodes: [ep("e1", 1), ep("e2", 2)],
  scenes: [
    scene("s1", "e1", "INT. COASTAL HIGH SCHOOL GYM - DAY"),
    scene("s2", "e2", "INT. RIVAL HIGH SCHOOL GYM - NIGHT"),
  ],
  dialogueLines: [
    line("e1", "s1", "SEAN", "c-sean"),
    line("e1", "s1", "TEAMMATE", "c-team"),
    line("e1", "s1", "TEAMMATE (O.S.)", "c-team"),
    line("e1", "s1", "COACH"),
    line("e2", "s2", "YUMEKO", "c-yumeko"),
    line("e2", "s2", "TEAMMATE", "c-team"),
  ],
} as unknown as ProjectData;

describe("supporting cast: the evidence", () => {
  it("each generic cue of each Episode is one group, with the leads in its scenes and where", () => {
    const groups = castGroups(data);
    expect(groups.map((g) => g.id)).toEqual(["1:TEAMMATE", "1:COACH", "2:TEAMMATE"]);
    const [t1, c1, t2] = groups;
    expect(t1).toMatchObject({
      lines: 2,
      with: ["Sean"],
      places: ["COASTAL HIGH SCHOOL GYM"],
      characterId: "c-team",
    });
    expect(c1).toMatchObject({ lines: 1, characterId: null });
    expect(t2).toMatchObject({ lines: 1, with: ["Yumeko"], places: ["RIVAL HIGH SCHOOL GYM"] });
  });
  it("the request asks for exactly one idea per group, is marked for its project, and fits the limit", () => {
    const groups = castGroups(data);
    const text = castInstruction(data, groups);
    expect(isCastRequest(text, P)).toBe(true);
    expect(isCastRequest(text, "other")).toBe(false);
    expect(text).toContain("Give exactly 3 ideas");
    expect(text).toContain("E2 TEAMMATE · 1 line · with Yumeko · at RIVAL HIGH SCHOOL GYM");
    const many = Array.from({ length: 60 }, (_, i) => ({
      ...groups[0]!,
      id: `${i}:X`,
      episodeNumber: i + 1,
    }));
    expect(castInstruction(data, many).length).toBeLessThanOrEqual(LIMITS.instruction);
  });
});

describe("supporting cast: Prism's answer", () => {
  it("the same name is the same person; an extra is no one; the fullest description wins", () => {
    const plan = parseCastIdeas(
      [
        { title: "E1 TEAMMATE", detail: "Person: Kenji Mori\nWho: Sean's teammate.\nLook: Tall." },
        { title: "E1 Coach", detail: "Person: extra\nWho: a voice\nLook: -" },
        { title: "E2 TEAMMATE", detail: "Person: Aiko\nWho: Yumeko's teammate, a guard.\nLook: Short hair." },
        { title: "E9 NOBODY", detail: "Person: Ghost" },
      ],
      castGroups(data),
    );
    expect(plan.people.map((p) => [p.key, p.name])).toEqual([
      ["KENJI MORI", "Kenji Mori"],
      ["AIKO", "Aiko"],
    ]);
    expect(plan.assign).toEqual({ "1:TEAMMATE": "KENJI MORI", "1:COACH": "extra", "2:TEAMMATE": "AIKO" });
  });
});

describe("a cue set to different people in different Episodes stays so", () => {
  it("the matcher prefers who the cue is in the same Episode", () => {
    const kenji = character("c-kenji", "Kenji");
    const aiko = character("c-aiko", "Aiko");
    const lines = [
      line("e1", "s1", "TEAMMATE", "c-kenji"),
      line("e2", "s2", "TEAMMATE", "c-aiko"),
      line("e2", "s2", "TEAMMATE", "c-aiko"),
    ];
    const find = castMatcher({ characters: [kenji, aiko], dialogueLines: lines });
    expect(find("TEAMMATE", "e1")).toBe("c-kenji");
    expect(find("TEAMMATE", "e2")).toBe("c-aiko");
    expect(find("TEAMMATE")).toBe("c-aiko");
  });
  it("a stored line set to a named person is still found by its cue when the script is synced again", () => {
    const parsed = parseScreenplay("INT. GYM - DAY\n\nTEAMMATE\nPass it!\n");
    const stored = {
      id: "keep-me",
      sceneId: "sx",
      speakerLabel: "TEAMMATE",
      characterId: "c-kenji",
      originalText: "Pass it!",
      order: 0,
      locked: false,
    } as unknown as DialogueLine;
    const sync = syncScript(
      parsed,
      [{ id: "sx", slugline: "INT. GYM - DAY", order: 0 } as unknown as Scene],
      [stored],
      () => ["KENJI", "TEAMMATE"],
    );
    expect(sync.scenes[0]!.lines[0]!.existingId).toBe("keep-me");
  });
});

describe("names written into a script", () => {
  it("a name becomes a cue: upper case, no accents or parentheses; a name that cannot be one is refused", () => {
    expect(cueOf("Kōji Mori")).toBe("KOJI MORI");
    expect(cueOf("Sean (Slam Dunk style)")).toBe("SEAN");
    expect(cueOf("健二")).toBeNull();
  });
  it("only the chosen cues change, keeping their parentheses and indent; dialogue and action stay as written", () => {
    const text = [
      "INT. GYM - DAY",
      "",
      "The TEAMMATE waves.",
      "",
      "TEAMMATE",
      "Teammate, pass it!",
      "",
      "    TEAMMATE (O.S.)",
      "Over here!",
      "",
      "COACH: Run it again.",
      "",
      "SEAN",
      "Okay.",
    ].join("\n");
    const out = renameCues(
      text,
      new Map([
        ["TEAMMATE", "KENJI"],
        ["COACH", "COACH TAKEDA"],
      ]),
    );
    expect(out.renamed).toBe(3);
    expect(out.text.split("\n")).toEqual([
      "INT. GYM - DAY",
      "",
      "The TEAMMATE waves.",
      "",
      "KENJI",
      "Teammate, pass it!",
      "",
      "    KENJI (O.S.)",
      "Over here!",
      "",
      "COACH TAKEDA: Run it again.",
      "",
      "SEAN",
      "Okay.",
    ]);
  });
});
