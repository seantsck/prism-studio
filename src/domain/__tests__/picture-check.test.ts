import { describe, expect, it } from "vitest";
import { buildSeedProject } from "@/data/seed";
import { buildShotContext } from "@/domain/context";
import { assembleGenerationPackage } from "@/domain/generation-package";
import {
  CHECK_ANSWER_SCHEMA,
  checkEstimateUsd,
  checkQuestion,
  judgeCheck,
  parseCheckAnswer,
  pictureCheckInputs,
  redoNoteFrom,
  wrongPeople,
  type CheckAnswer,
  type PictureCheckBrief,
} from "../picture-check";

const brief: PictureCheckBrief = {
  v: 1,
  shotCode: "6I",
  moment: "Yumeko answers",
  style: "hand-drawn 1990s basketball anime",
  drawn: true,
  people: [
    { name: "Sean", outfit: "red jersey", refs: [0] },
    { name: "Yumeko", outfit: "white jersey", refs: [1] },
  ],
  speaker: "Yumeko",
  place: { name: "Coastal gym", ref: 2 },
  refLabels: ["Sean: main reference picture", "Yumeko: main reference picture", "Coastal gym: main picture"],
};
const fine: CheckAnswer = {
  style_matches: "yes",
  style_note: "",
  people_seen: 2,
  single_image: true,
  characters: [
    { name: "Sean", present: "yes", same_person: "yes", outfit_matches: "yes", note: "" },
    { name: "Yumeko", present: "yes", same_person: "yes", outfit_matches: "yes", note: "" },
  ],
  speaker_visible: "yes",
  lettering: false,
  other_problems: [],
};

describe("what a picture check is asked", () => {
  it("names the series style, the people with their reference images and outfits, the speaker and the place", () => {
    const q = checkQuestion(brief);
    expect(q).toContain(
      "Series style: hand-drawn 1990s basketball anime — a drawn illustration, never a photograph",
    );
    expect(q).toContain("Sean (reference image 2), wearing red jersey");
    expect(q).toContain("Yumeko (reference image 3), wearing white jersey");
    expect(q).toContain("Yumeko is speaking in this moment.");
    expect(q).toContain("Place: Coastal gym (reference image 4).");
  });

  it("is built from a Shot's package: one main picture per person, the place's, never more than 8", () => {
    const data = buildSeedProject();
    data.bible.visualStyle = "anime";
    const shot = data.shots.find((s) => s.characters.length > 0)!;
    const pkg = assembleGenerationPackage(buildShotContext(data, shot.id), new Date("2026-01-01T00:00:00Z"));
    const { brief: b, referenceAssetIds } = pictureCheckInputs(pkg);
    expect(b.shotCode).toBe(shot.shotCode);
    expect(b.style).toBe("anime");
    expect(b.people.map((p) => p.name)).toEqual(pkg.characters.map((c) => c.name));
    expect(referenceAssetIds.length).toBe(b.refLabels.length);
    expect(referenceAssetIds.length).toBeLessThanOrEqual(8);
    for (const p of b.people) for (const i of p.refs) expect(i).toBeLessThan(referenceAssetIds.length);
  });

  it("asks for a strict answer (every field required)", () => {
    expect(CHECK_ANSWER_SCHEMA.required).toEqual(Object.keys(CHECK_ANSWER_SCHEMA.properties));
    const item = CHECK_ANSWER_SCHEMA.properties.characters.items;
    expect(item.required).toEqual(Object.keys(item.properties));
  });

  it("costs about a tenth of a cent for a 1536×1024 picture and 3 references, as a ceiling", () => {
    const usd = checkEstimateUsd({
      frame: { width: 1536, height: 1024 },
      references: [
        { width: 1024, height: 1536 },
        { width: 1024, height: 1536 },
        { width: 1536, height: 1024 },
      ],
      brief,
    });
    expect(usd).toBeGreaterThan(0.0008);
    expect(usd).toBeLessThan(0.002);
  });
});

describe("what a picture check finds", () => {
  it("a picture that matches has no problems", () => {
    expect(judgeCheck(brief, fine)).toEqual({ verdict: "looks_right", problems: [] });
  });

  it("only a clear no is a problem: unsure never is", () => {
    const unsure: CheckAnswer = {
      ...fine,
      style_matches: "unsure",
      speaker_visible: "unsure",
      characters: fine.characters.map((c) => ({ ...c, same_person: "unsure", outfit_matches: "unsure" })),
    };
    expect(judgeCheck(brief, unsure).verdict).toBe("looks_right");
  });

  it("names each problem in plain words, with the person it is about", () => {
    const bad: CheckAnswer = {
      ...fine,
      style_matches: "no",
      style_note: "Sean looks photographic",
      people_seen: 3,
      single_image: false,
      characters: [
        {
          name: "sean",
          present: "yes",
          same_person: "no",
          outfit_matches: "no",
          note: "older, different hair",
        },
        { name: "Yumeko", present: "no", same_person: "unsure", outfit_matches: "unsure", note: "" },
        { name: "Someone else", present: "no", same_person: "no", outfit_matches: "no", note: "" },
      ],
      speaker_visible: "no",
      lettering: true,
      other_problems: ["Only an arm is visible"],
    };
    const r = judgeCheck(brief, bad);
    expect(r.verdict).toBe("needs_a_look");
    expect(r.problems.map((p) => p.kind)).toEqual([
      "style",
      "collage",
      "extra_person",
      "wrong_face",
      "wrong_outfit",
      "missing_person",
      "speaker_missing",
      "lettering",
      "other",
    ]);
    expect(r.problems.find((p) => p.kind === "wrong_face")).toMatchObject({
      name: "Sean",
      text: "Sean does not look like their reference picture: older, different hair",
    });
    // someone not in the brief is ignored
    expect(r.problems.some((p) => p.text.includes("Someone else"))).toBe(false);
    expect(wrongPeople(r.problems)).toEqual(["Sean"]);
    expect(redoNoteFrom(r.problems)).toContain("Not in the series style: Sean looks photographic.");
  });

  it("reads only the shape asked for", () => {
    expect(parseCheckAnswer(fine)).toEqual(fine);
    expect(parseCheckAnswer({ ...fine, style_matches: "maybe" })).toBeNull();
    expect(parseCheckAnswer({ ...fine, people_seen: -1 })).toBeNull();
    expect(parseCheckAnswer("nope")).toBeNull();
    expect(parseCheckAnswer({ ...fine, other_problems: ["a", "b", "c", "d"] })!.other_problems).toHaveLength(
      3,
    );
  });
});
