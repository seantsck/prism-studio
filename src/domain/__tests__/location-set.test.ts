import { describe, expect, it } from "vitest";
import {
  headingParts,
  isKeyOfView,
  lightOf,
  locationPlan,
  locationSetKey,
  locationSetSlots,
  misplacedScenes,
  withSlot,
} from "../location-set";
import type { DialogueLine, Episode, Location, Scene } from "../schemas";

const ep = (id: string, number: number) => ({ id, number }) as unknown as Episode;
let n = 0;
const scene = (episodeId: string, order: number, slugline: string, locationId = "school") =>
  ({
    id: `s${n++}`,
    episodeId,
    order,
    sceneNumber: String(order + 1),
    slugline,
    intExt: slugline.startsWith("EXT") ? "EXT" : "INT",
    timeOfDay: "",
    locationId,
  }) as unknown as Scene;
const line = (sceneId: string, speakerLabel: string) =>
  ({ sceneId, speakerLabel, characterId: null }) as unknown as DialogueLine;

describe("a scene heading's parts", () => {
  it("splits the place, the areas and the time", () => {
    expect(headingParts("EXT. COASTAL HIGH SCHOOL - GYM ENTRANCE - LATE AFTERNOON")).toEqual({
      place: "COASTAL HIGH SCHOOL",
      areas: ["GYM ENTRANCE"],
      time: "LATE AFTERNOON",
    });
    expect(headingParts("INT. COASTAL HIGH SCHOOL GYM - DUSK")).toEqual({
      place: "COASTAL HIGH SCHOOL GYM",
      areas: [],
      time: "DUSK",
    });
    expect(headingParts("EXT. COASTAL HIGH SCHOOL — MORNING").time).toBe("MORNING");
  });
  it("the light a time needs: ordinary daylight and continuations need none", () => {
    expect(
      [
        "MORNING",
        "LATE MORNING",
        "DAY",
        "AFTERNOON",
        "LATE AFTERNOON",
        "DUSK",
        "EARLY EVENING",
        "EVENING",
        "NIGHT",
        "CONTINUOUS",
        "LATER",
      ].map(lightOf),
    ).toEqual(["morning", "", "", "", "late afternoon", "dusk", "dusk", "evening", "night", "", ""]);
  });
});

describe("the pictures a location's script needs", () => {
  const episodes = [ep("e1", 1), ep("e2", 2), ep("e5", 5)];
  const scenes = [
    scene("e1", 0, "EXT. COASTAL HIGH SCHOOL - MORNING"),
    scene("e1", 9, "EXT. COASTAL HIGH SCHOOL - LATER"),
    scene("e1", 11, "EXT. COASTAL HIGH SCHOOL COURTYARD - LATE AFTERNOON"),
    scene("e1", 13, "EXT. COASTAL HIGH SCHOOL - DUSK"),
    scene("e1", 22, "EXT. COASTAL HIGH SCHOOL GATE - DUSK"),
    scene("e2", 0, "EXT. COASTAL HIGH SCHOOL - MORNING"),
    scene("e5", 0, "EXT. COASTAL HIGH SCHOOL - GYM ENTRANCE - LATE AFTERNOON"),
    scene("e5", 2, "INT. COASTAL HIGH SCHOOL - GYMNASIUM - EARLY EVENING"),
    scene("e1", 1, "INT. COASTAL HIGH SCHOOL GYM - MORNING", "gym"),
  ];
  const school = { id: "school", name: "Coastal High School" } as Location;
  const gym = { id: "gym", name: "Coastal High School Gym" } as Location;
  const lines = [line(scenes[3]!.id, "SEAN"), line(scenes[3]!.id, "YUMEKO")];
  const plan = locationPlan({ scenes, episodes, dialogueLines: lines }, school);

  it("main view first, an establishing view where episodes open, each named area, each light, a reverse where people talk", () => {
    expect(plan.map((v) => v.id)).toEqual([
      "main",
      "establishing",
      "area:courtyard",
      "area:gate",
      "area:gym entrance",
      "area:gymnasium",
      "time:morning",
      "time:late afternoon",
      "time:dusk",
      "reverse",
    ]);
    expect(plan[0]!.intent).toBe("exterior_view");
    expect(plan.find((v) => v.id === "establishing")!.why).toBe("3 episodes open here (1.1, 2.1, 5.1)");
    expect(plan.find((v) => v.id === "area:courtyard")!.why).toBe("Scene 1.12");
    expect(plan.find((v) => v.id === "time:dusk")!.why).toBe("Scenes 1.14, 1.23, 5.3");
    expect(plan.find((v) => v.id === "area:gate")!.direction).toMatch(/^Show the gate of this place/);
  });

  it("what the script needs is ticked; a light one scene needs, or a short exchange, is optional", () => {
    const by = Object.fromEntries(plan.map((v) => [v.id, v.needed]));
    expect(by).toMatchObject({
      main: true,
      establishing: true,
      "area:courtyard": true,
      "time:morning": true, // 1.1, 2.1
      "time:late afternoon": true, // 1.12, 5.1
      "time:dusk": true,
      reverse: false, // one conversation
    });
  });

  it("a whole location that is a part of another is offered to move there (School Courtyard: the school's courtyard)", () => {
    const yard = { id: "yard", name: "School Courtyard" } as Location;
    const s = [...scenes, scene("e1", 2, "EXT. SCHOOL COURTYARD - LUNCHTIME", "yard")];
    expect(misplacedScenes({ scenes: s, episodes, locations: [school, gym, yard] }, yard)).toEqual([
      {
        toId: "school",
        toName: "Coastal High School",
        area: "courtyard",
        sceneIds: [s.at(-1)!.id],
        refs: ["1.3"],
      },
    ]);
  });

  it("a heading naming the place itself as its part is not a part of it (GYMNASIUM in the gym)", () => {
    const moved = scenes.map((x) => (x.slugline.includes("GYMNASIUM") ? { ...x, locationId: "gym" } : x));
    expect(locationPlan({ scenes: moved, episodes, dialogueLines: [] }, gym).map((v) => v.id)).toEqual([
      "main",
      "time:morning",
      "time:dusk",
    ]);
  });

  it("a place inside, seen in one scene, opening nothing, with no talk: just its main view (and its light)", () => {
    expect(locationPlan({ scenes, episodes, dialogueLines: [] }, gym).map((v) => v.id)).toEqual([
      "main",
      "time:morning",
    ]);
  });

  it("scenes whose heading names another location are offered to move there (an entrance stays outside)", () => {
    expect(misplacedScenes({ scenes, episodes, locations: [school, gym] }, school)).toEqual([
      {
        toId: "gym",
        toName: "Coastal High School Gym",
        area: "gymnasium",
        sceneIds: [scenes[7]!.id],
        refs: ["5.3"],
      },
    ]);
  });

  it("each picture has its own place in the Visual Bible, and a key that names it", () => {
    let loc = { ...school, visualBible: {} } as unknown as Location;
    const courtyard = plan.find((v) => v.id === "area:courtyard")!;
    loc = { ...loc, visualBible: withSlot(loc, plan[0]!, "a-main") };
    loc = { ...loc, visualBible: withSlot(loc, courtyard, "a-court") };
    const slots = locationSetSlots(loc, plan);
    expect(slots.main).toBe("a-main");
    expect(slots["area:courtyard"]).toBe("a-court");
    expect(slots["area:gate"]).toBeNull();
    expect(
      locationSetSlots({ ...loc, visualBible: withSlot(loc, courtyard, null) }, plan)["area:courtyard"],
    ).toBeNull();
    expect(isKeyOfView(locationSetKey("ab12", "area:gym entrance"), "area:gym entrance")).toBe(true);
    expect(isKeyOfView(locationSetKey("ab12", "area:gym entrance"), "area:gate")).toBe(false);
    // a batch id with dashes (a random UUID) still names the view
    expect(isKeyOfView(locationSetKey("6f1c-9a2b-77", "main"), "main")).toBe(true);
    expect(isKeyOfView("locset-cec56531-97e-establishing", "establishing")).toBe(true);
    // a picture made before the plan as "another time of day" stays where it was put (its light), never refilled here
    expect(isKeyOfView("locset-ab12-variant", "time:dusk")).toBe(false);
  });
});
