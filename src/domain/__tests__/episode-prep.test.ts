import { describe, expect, it } from "vitest";
import { castMatcher, episodePrep, personKey, placeKey, placeMatcher } from "../episode-prep";
import type { Character, DialogueLine, Location, Scene } from "../schemas";

const EP = "00000000-0000-4000-8000-0000000000e1";
const EP2 = "00000000-0000-4000-8000-0000000000e2";

const character = (id: string, name: string, trashedAt: string | null = null) =>
  ({ id, name, trashedAt }) as unknown as Character;
const location = (id: string, name: string) => ({ id, name, trashedAt: null }) as unknown as Location;
let order = 0;
const scene = (id: string, slugline: string, locationId: string | null = null, episodeId = EP) =>
  ({
    id,
    episodeId,
    slugline,
    sceneNumber: id,
    intExt: slugline.startsWith("EXT") ? "EXT" : "INT",
    locationId,
    characterIds: [],
    order: order++,
  }) as unknown as Scene;
const line = (sceneId: string, speakerLabel: string, characterId: string | null = null, episodeId = EP) =>
  ({ id: `${sceneId}-${order++}`, episodeId, sceneId, speakerLabel, characterId }) as unknown as DialogueLine;

describe("episode prep: names", () => {
  it("a cue and a character name compare without their parentheses", () => {
    expect(personKey("SEAN (CONT'D)")).toBe("SEAN");
    expect(personKey("YUMEKO (CONT’D)")).toBe("YUMEKO");
    expect(personKey("Sean (Slam Dunk style)")).toBe("SEAN");
    expect(personKey("COACH (O.S.)")).toBe("COACH");
  });
  it("a heading's place is the part before its time", () => {
    expect(placeKey("INT. COASTAL HIGH SCHOOL GYM - DUSK")).toBe("COASTAL HIGH SCHOOL GYM");
    expect(placeKey("EXT. COASTAL HIGH SCHOOL - LATER")).toBe("COASTAL HIGH SCHOOL");
    expect(placeKey("INT. MUNICIPAL GYM — COURT")).toBe("MUNICIPAL GYM");
    expect(placeKey("INT/EXT. CAR - NIGHT")).toBe("CAR");
  });
});

describe("episode prep: who speaks", () => {
  const sean = character("c-sean", "Sean (Slam Dunk style)");
  const old = character("c-old", "Sean", "2026-11-29T00:00:00Z");
  const yumeko = character("c-yumeko", "Yumeko");
  it("SEAN is the only Sean in the cast; one in the Trash is never matched", () => {
    const find = castMatcher({ characters: [old, sean, yumeko], dialogueLines: [] });
    expect(find("SEAN")).toBe("c-sean");
    expect(find("SEAN (CONT'D)")).toBe("c-sean");
    expect(find("YUMEKO (O.S.)")).toBe("c-yumeko");
    expect(find("TEAMMATE")).toBeNull();
  });
  it("a cue the creator linked once is that character everywhere", () => {
    const aiko = character("c-aiko", "Aiko");
    const find = castMatcher({ characters: [aiko], dialogueLines: [line("s1", "TEAMMATE", "c-aiko")] });
    expect(find("TEAMMATE (O.S.)")).toBe("c-aiko");
  });
  it("two characters of the same first name are not guessed", () => {
    const find = castMatcher({
      characters: [character("a", "Sean (young)"), character("b", "Sean (old)")],
      dialogueLines: [],
    });
    expect(find("SEAN")).toBeNull();
  });
});

describe("episode prep: places", () => {
  it("a place set once is that place in every episode", () => {
    const find = placeMatcher({
      locations: [location("l-gym", "Home gym")],
      scenes: [scene("a", "INT. COASTAL HIGH SCHOOL GYM - DAY", "l-gym")],
    });
    expect(find("INT. COASTAL HIGH SCHOOL GYM - NIGHT")).toBe("l-gym");
    expect(find.named("INT. COASTAL HIGH SCHOOL GYM - NIGHT")).toBeNull();
    expect(find("INT. HOME GYM - NIGHT")).toBe("l-gym");
  });

  it("an episode's headings group into places, with a part offered as the same place as the whole", () => {
    const scenes = [
      scene("1", "EXT. COASTAL HIGH SCHOOL - MORNING"),
      scene("2", "INT. COASTAL HIGH SCHOOL GYM - MORNING"),
      scene("3", "INT. COASTAL HIGH SCHOOL GYM - DUSK"),
      scene("4", "EXT. COASTAL HIGH SCHOOL COURTYARD - LATE AFTERNOON"),
      scene("5", "INT. RIVAL HIGH SCHOOL GYM - NIGHT"),
      scene("x", "INT. RIVAL HIGH SCHOOL GYM - DAY", "l-rival", EP2),
    ];
    const { places } = episodePrep(
      {
        scenes,
        dialogueLines: [],
        characters: [],
        locations: [location("l-rival", "Rival gym")],
      },
      { id: EP },
    );
    expect(places.map((p) => [p.key, p.scenes.length])).toEqual([
      ["COASTAL HIGH SCHOOL", 1],
      ["COASTAL HIGH SCHOOL GYM", 2],
      ["COASTAL HIGH SCHOOL COURTYARD", 1],
      ["RIVAL HIGH SCHOOL GYM", 1],
    ]);
    const by = Object.fromEntries(places.map((p) => [p.key, p.suggestion]));
    expect(by["COASTAL HIGH SCHOOL GYM"]).toEqual({ kind: "new", name: "Coastal High School Gym" });
    // outside, a part of the school: the same place as the school (the gym is inside: its own place)
    expect(by["COASTAL HIGH SCHOOL COURTYARD"]).toEqual({ kind: "same", key: "COASTAL HIGH SCHOOL" });
    // set in another episode: that location
    expect(by["RIVAL HIGH SCHOOL GYM"]).toEqual({ kind: "location", id: "l-rival" });
  });
});

describe("episode prep: people", () => {
  it("speakers are grouped by name; a few lines or several scenes make a side character, else an extra", () => {
    const scenes = [scene("a", "INT. GYM - DAY"), scene("b", "INT. GYM - NIGHT")];
    const lines = [
      line("a", "SEAN"),
      line("a", "SEAN (CONT'D)"),
      line("a", "TEAMMATE"),
      line("a", "TEAMMATE (O.S.)"),
      line("b", "TEAMMATE"),
      line("a", "STUDENT"),
      line("b", "COACH"),
      line("a", "COACH (O.S.)"),
    ];
    const { people } = episodePrep(
      {
        scenes,
        dialogueLines: lines,
        characters: [character("c-sean", "Sean (Slam Dunk style)")],
        locations: [],
      },
      { id: EP },
    );
    const by = Object.fromEntries(people.map((p) => [p.key, p]));
    expect(by.TEAMMATE!.lines).toBe(3);
    expect(by.TEAMMATE!.suggestion).toEqual({ kind: "new", name: "Teammate" });
    expect(by.SEAN!.suggestion).toEqual({ kind: "character", id: "c-sean" });
    expect(by.COACH!.suggestion).toEqual({ kind: "new", name: "Coach" }); // two scenes
    expect(by.STUDENT!.suggestion).toEqual({ kind: "extra" });
    expect(people[0]!.key).toBe("TEAMMATE"); // most lines first
  });
});
