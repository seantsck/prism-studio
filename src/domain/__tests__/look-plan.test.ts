import { describe, expect, it } from "vitest";
import {
  isLooksRequest,
  isWearsRule,
  lookEvidence,
  looksInstruction,
  MAX_PLANNED_CHARACTERS,
  parseLookIdeas,
  parseLookLine,
  variedOccasions,
  wearsRule,
} from "../look-plan";
import type { Character, CharacterLook, DialogueLine, ProjectData, Scene } from "../schemas";
import { LIMITS, requestedCount } from "../story/writing";
import { castGroups, castInstruction } from "../supporting-cast";

const P = "c7393620-29b5-467e-a6aa-de8269fd0a43";
const character = (id: string, name: string, partSize: "lead" | "supporting" = "supporting", look = "") =>
  ({
    id,
    name,
    partSize,
    trashedAt: null,
    description: "",
    physicalDescription: look,
  }) as unknown as Character;
const scene = (id: string, slugline: string, characterIds: string[] = []) =>
  ({ id, episodeId: "e1", slugline, characterIds }) as unknown as Scene;
let n = 0;
const line = (sceneId: string, characterId: string) =>
  ({ id: `l${n++}`, episodeId: "e1", sceneId, characterId, speakerLabel: "X" }) as unknown as DialogueLine;

const yumeko = character("c-y", "Yumeko", "lead", "Shoulder-length black hair, composed face.");
const sean = character("c-s", "Sean (Slam Dunk style)", "lead");
const coach = character("c-c", "Coach Sato");
const silent = character("c-x", "Nobody");
const data = {
  project: { id: P },
  characters: [coach, sean, yumeko, silent],
  looks: [{ id: "k1", characterId: "c-s" } as unknown as CharacterLook],
  episodes: [{ id: "e1", number: 1 }],
  scenes: [
    scene("s1", "INT. COASTAL HIGH SCHOOL - GYMNASIUM - EARLY EVENING"),
    scene("s2", "INT. COASTAL HIGH SCHOOL - GYMNASIUM - NIGHT"),
    scene("s3", "EXT. SCHOOL COURTYARD - DAY", ["c-y"]),
    scene("s4", "INT. COASTAL HIGH SCHOOL - CLASSROOM"),
  ],
  dialogueLines: [
    line("s1", "c-y"),
    line("s2", "c-y"),
    line("s4", "c-y"),
    line("s1", "c-c"),
    line("s1", "c-s"),
  ],
} as unknown as ProjectData;

describe("looks: where the scripts put each character", () => {
  it("covers everyone in a scene with no Look yet, leads first; places keep their part and lose their time", () => {
    const evidence = lookEvidence(data);
    expect(evidence.map((e) => e.character.name)).toEqual(["Yumeko", "Coach Sato"]);
    expect(evidence[0]!.occasions).toEqual([
      { where: "COASTAL HIGH SCHOOL - GYMNASIUM", scenes: 2 },
      { where: "COASTAL HIGH SCHOOL - CLASSROOM", scenes: 1 },
      { where: "SCHOOL COURTYARD", scenes: 1 },
    ]);
  });
});

describe("looks: the occasions sent", () => {
  it("at most two of a kind of place, so one seen once is not crowded out by the tenth gym", () => {
    const occasions = [
      "COASTAL HIGH SCHOOL GYM",
      "COASTAL HIGH SCHOOL",
      "RIVAL HIGH SCHOOL GYM",
      "SEASIDE HIGH SCHOOL GYM",
      "GYM",
      "AWAY SCHOOL GYMNASIUM",
      "MUNICIPAL GYM - COURT",
      "COASTAL FERRY TERMINAL - WAITING AREA",
      "COASTAL HIGH SCHOOL COURTYARD",
      "COASTAL PATH",
    ].map((where, i) => ({ where, scenes: 20 - i }));
    expect(variedOccasions(occasions, 6).map((o) => o.where)).toEqual([
      "COASTAL HIGH SCHOOL GYM",
      "COASTAL HIGH SCHOOL",
      "RIVAL HIGH SCHOOL GYM",
      "COASTAL FERRY TERMINAL - WAITING AREA",
      "COASTAL HIGH SCHOOL COURTYARD",
      "COASTAL PATH",
    ]);
  });
});

describe("looks: the request", () => {
  it("asks for one idea per character, in a count the writing request reads back, marked for its project", () => {
    const { text, covered } = looksInstruction(data, lookEvidence(data));
    expect(covered).toHaveLength(2);
    expect(isLooksRequest(text, P)).toBe(true);
    expect(isLooksRequest(text, "another")).toBe(false);
    expect(requestedCount(text, "ideas")).toBe(2);
    expect(text).toContain(
      "- Yumeko (lead) · looks: Shoulder-length black hair, composed face. · scenes at: COASTAL HIGH SCHOOL - GYMNASIUM ×2, COASTAL HIGH SCHOOL - CLASSROOM ×1, SCHOOL COURTYARD ×1",
    );
    // one character: still a count the request reads back
    const one = looksInstruction(data, lookEvidence(data).slice(0, 1));
    expect(requestedCount(one.text, "ideas")).toBe(1);
  });
  it("stays within the request limit by covering fewer characters", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      character: character(`c${i}`, `Person Number ${i} With A Long Name`, "supporting", "x".repeat(300)),
      lines: 40 - i,
      occasions: Array.from({ length: 8 }, (_, k) => ({
        where: `A VERY LONG PLACE NAME ${k} - AND ITS PART`,
        scenes: 3,
      })),
    }));
    const { text, covered } = looksInstruction(data, many);
    expect(text.length).toBeLessThanOrEqual(LIMITS.instruction);
    expect(covered.length).toBeGreaterThan(0);
    expect(covered.length).toBeLessThanOrEqual(MAX_PLANNED_CHARACTERS);
    expect(requestedCount(text, "ideas")).toBe(covered.length);
  });
  it("the supporting cast request also names a count the writing request reads back", () => {
    const cast = {
      ...data,
      bible: { premise: "" },
      dialogueLines: [{ ...line("s1", "c-y"), characterId: null, speakerLabel: "GIRL" }],
    } as unknown as ProjectData;
    const groups = castGroups(cast);
    expect(groups).toHaveLength(1);
    expect(requestedCount(castInstruction(cast, groups).text, "ideas")).toBe(1);
  });
});

describe("looks: Prism's answer", () => {
  it("a line is a Look: its name, wardrobe and the rest by label; 'none' is nothing", () => {
    expect(
      parseLookLine(
        "- Look: Game uniform. | Wardrobe: white jersey with navy trim, number 7 | Shoes: white high-tops | Hair: low ponytail | Accessories: none | When: games at the Coastal High gym",
      ),
    ).toEqual({
      name: "Game uniform",
      wardrobe: "white jersey with navy trim, number 7",
      shoes: "white high-tops",
      hair: "low ponytail",
      accessories: "",
      when: "games at the Coastal High gym",
    });
    // as a model may write it: numbered, with bold labels
    expect(
      parseLookLine("2. **Look 2:** School uniform | **Wardrobe:** navy blazer, grey skirt"),
    ).toMatchObject({
      name: "School uniform",
      wardrobe: "navy blazer, grey skirt",
    });
    expect(parseLookLine("Wardrobe: something")).toBeNull();
    expect(parseLookLine("Look: Nameless outfit")).toBeNull();
  });
  it("each idea is one character's Looks (by name), without repeats, at most four", () => {
    const plan = parseLookIdeas(
      [
        {
          title: "YUMEKO",
          detail: [
            "Look: Game uniform | Wardrobe: jersey | When: games",
            "Look: game uniform | Wardrobe: jersey again",
            "Look: School uniform | Outfit: blazer and skirt | Footwear: loafers",
            "some other line",
            "Look: A | Wardrobe: a",
            "Look: B | Wardrobe: b",
            "Look: C | Wardrobe: c",
          ].join("\n"),
        },
        { title: "Somebody Else", detail: "Look: X | Wardrobe: y" },
        { title: "Coach Sato", detail: "no looks here" },
      ],
      [yumeko, coach],
    );
    expect(plan.characters).toHaveLength(1);
    expect(plan.characters[0]!.characterId).toBe("c-y");
    expect(plan.characters[0]!.looks.map((l) => l.name)).toEqual([
      "Game uniform",
      "School uniform",
      "A",
      "B",
    ]);
    expect(plan.characters[0]!.looks[1]).toMatchObject({ wardrobe: "blazer and skirt", shoes: "loafers" });
  });
});

describe("looks: the Bible's continuity rule", () => {
  it("says what a character wears where, and grows when looks are added later", () => {
    const rule = wearsRule("Yumeko", [
      { name: "Game uniform", when: "games." },
      { name: "School uniform", when: "" },
    ]);
    expect(rule).toBe("Yumeko wears: Game uniform (games); School uniform.");
    expect(isWearsRule(rule, "yumeko")).toBe(true);
    expect(isWearsRule(rule, "Sean")).toBe(false);
    expect(wearsRule("Yumeko", [{ name: "Casual", when: "weekends" }], rule)).toBe(
      "Yumeko wears: Game uniform (games); School uniform; Casual (weekends).",
    );
  });
});
