import { describe, expect, it } from "vitest";
import {
  characterWardrobe,
  lookForHeading,
  lookWhen,
  sceneShotStatus,
  sceneWardrobe,
} from "../episode-shots";
import { wearsRule } from "../look-plan";
import type { Character, CharacterLook, DialogueLine, ProjectData, Scene } from "../schemas";

const look = (id: string, characterId: string, name: string, episodeId: string | null = null) =>
  ({ id, characterId, name, episodeId }) as unknown as CharacterLook;
const character = (id: string, name: string, trashedAt: string | null = null) =>
  ({ id, name, trashedAt }) as unknown as Character;

const RULE =
  "Mika wears: Home team game/practice uniform (All gym scenes and outdoor practice); School uniform (School courtyard, gate, and ferry terminal).";
const mika = [
  { id: "game", name: "Home team game/practice uniform", when: "All gym scenes and outdoor practice" },
  { id: "school", name: "School uniform", when: "School courtyard, gate, and ferry terminal" },
];

describe("what a Look is worn for", () => {
  it("is read back from the wears rule the Looks step wrote, parentheses in the note included", () => {
    expect(lookWhen(RULE, "School uniform")).toBe("School courtyard, gate, and ferry terminal");
    expect(lookWhen(RULE, "home team GAME/practice uniform")).toBe("All gym scenes and outdoor practice");
    expect(lookWhen("Aki wears: Kit (games (home and away)); Coat.", "Kit")).toBe("games (home and away)");
    // a Look the rule does not mention, a Look with no note, no rule at all
    expect(lookWhen(RULE, "Raincoat")).toBe("");
    expect(lookWhen("Aki wears: Kit; Coat.", "Coat")).toBe("");
    expect(lookWhen(undefined, "Kit")).toBe("");
    // exactly what the Looks step writes
    expect(lookWhen(wearsRule("Aki", [{ name: "Kit", when: "Games." }]), "Kit")).toBe("Games");
  });
});

describe("the Look a scene calls for", () => {
  it("follows the kind of place: a gym is a gym whatever school it is in", () => {
    expect(lookForHeading(mika, "INT. COASTAL HIGH SCHOOL GYM - MORNING")).toBe("game");
    expect(lookForHeading(mika, "INT. RIVAL HIGH SCHOOL GYMNASIUM - NIGHT")).toBe("game");
    expect(lookForHeading(mika, "EXT. SCHOOL COURTYARD - LUNCHTIME")).toBe("school");
    expect(lookForHeading(mika, "EXT. COASTAL HIGH SCHOOL - LATER")).toBe("school");
    expect(lookForHeading(mika, "INT. COASTAL FERRY TERMINAL - WAITING AREA - NIGHT")).toBe("school");
  });
  it("lets the part of a place decide over the place it is part of", () => {
    expect(lookForHeading(mika, "INT. COASTAL HIGH SCHOOL - GYMNASIUM - EARLY EVENING")).toBe("game");
    expect(lookForHeading(mika, "INT. COASTAL HIGH SCHOOL — GYM ENTRANCE — NIGHT")).toBe("game");
    expect(lookForHeading(mika, "EXT. SPORTS CENTRE - COURTYARD - DAY")).toBe("school");
  });
  it("tells a school's gym from the school itself, for someone who visits both", () => {
    const visitor = [
      { id: "kit", name: "Away team practice/game uniform", when: "Away and visiting gyms, outdoor court" },
      { id: "casual", name: "School-day casual", when: "School entrances and ferry terminal" },
    ];
    expect(lookForHeading(visitor, "INT. NORTH HIGH SCHOOL GYM - AFTERNOON")).toBe("kit");
    expect(lookForHeading(visitor, "INT. SOUTH HIGH SCHOOL GYM - DAY")).toBe("kit");
    expect(lookForHeading(visitor, "EXT. NORTH HIGH SCHOOL - LATE AFTERNOON")).toBe("casual");
    expect(lookForHeading(visitor, "EXT. SOUTH HIGH SCHOOL GATE - DUSK")).toBe("casual");
  });
  it("one Look is worn everywhere; with nothing to go on the Look made first; with no Look, none", () => {
    expect(lookForHeading([mika[1]!], "INT. GYM - DAY")).toBe("school");
    expect(lookForHeading(mika, "EXT. COASTAL PATH - DUSK")).toBe("game");
    expect(lookForHeading([...mika].reverse(), "EXT. MOUNTAIN ROAD - DUSK")).toBe("school");
    expect(lookForHeading([], "INT. GYM - DAY")).toBeNull();
  });
});

describe("who wears what in a scene", () => {
  const data = {
    characters: [
      character("c-mika", "Mika"),
      character("c-coach", "Coach Abe"),
      character("c-gone", "Gone", "x"),
    ],
    looks: [
      look("game", "c-mika", "Home team game/practice uniform"),
      look("school", "c-mika", "School uniform"),
      look("ep2", "c-mika", "Festival yukata", "e2"),
      look("suit", "c-coach", "Tracksuit"),
    ],
    dialogueLines: [
      { sceneId: "s1", characterId: "c-coach" },
      { sceneId: "s1", characterId: "c-mika" },
      { sceneId: "s1", characterId: "c-coach" },
      { sceneId: "s1", characterId: null },
      { sceneId: "s2", characterId: "c-mika" },
    ] as unknown as DialogueLine[],
    bible: { continuityRules: ["No rain in episode 1.", RULE] },
  } as unknown as Pick<ProjectData, "characters" | "looks" | "dialogueLines" | "bible">;
  const scene = (id: string, slugline: string, characterIds: string[] = [], episodeId = "e1") =>
    ({ id, episodeId, slugline, characterIds }) as unknown as Scene;

  it("everyone who speaks or is listed, speakers first, each in the Look the place calls for", () => {
    expect(sceneWardrobe(data, scene("s1", "INT. HOME GYM - DAY", ["c-mika", "c-gone"]))).toEqual([
      {
        characterId: "c-coach",
        name: "Coach Abe",
        looks: [{ id: "suit", name: "Tracksuit" }],
        lookId: "suit",
      },
      {
        characterId: "c-mika",
        name: "Mika",
        looks: [
          { id: "game", name: "Home team game/practice uniform" },
          { id: "school", name: "School uniform" },
        ],
        lookId: "game",
      },
    ]);
    expect(sceneWardrobe(data, scene("s2", "EXT. SCHOOL GATE - MORNING"))[0]).toMatchObject({
      lookId: "school",
    });
  });
  it("a Look made for one Episode is offered only there; someone with no Look wears none", () => {
    const inTwo = characterWardrobe(data, data.characters[0]!, scene("s9", "EXT. SHRINE - NIGHT", [], "e2"));
    expect(inTwo.looks.map((l) => l.id)).toEqual(["game", "school", "ep2"]);
    expect(characterWardrobe(data, character("c-new", "New"), scene("s9", "INT. GYM - DAY"))).toEqual({
      characterId: "c-new",
      name: "New",
      looks: [],
      lookId: null,
    });
  });
});

describe("where a scene stands", () => {
  const plan = (status: "queued" | "running" | "ready" | "failed" | "applied", current = true) => ({
    id: "p",
    status,
    shots: 3,
    current,
  });
  it("planning and a plan to look over come before the Shots it already has", () => {
    expect(sceneShotStatus(0, null)).toBe("none");
    expect(sceneShotStatus(0, plan("queued"))).toBe("planning");
    expect(sceneShotStatus(4, plan("running"))).toBe("planning");
    expect(sceneShotStatus(0, plan("ready"))).toBe("planned");
    expect(sceneShotStatus(4, plan("ready"))).toBe("planned");
    expect(sceneShotStatus(0, plan("ready", false))).toBe("stale");
    // a Scene that has Shots is not asked to be planned again because an old plan went out of date
    expect(sceneShotStatus(4, plan("ready", false))).toBe("made");
    expect(sceneShotStatus(0, plan("failed"))).toBe("failed");
    expect(sceneShotStatus(4, plan("failed"))).toBe("made");
    expect(sceneShotStatus(4, plan("applied"))).toBe("made");
    expect(sceneShotStatus(0, plan("applied"))).toBe("none");
  });
});
