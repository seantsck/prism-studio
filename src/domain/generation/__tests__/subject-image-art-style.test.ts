import { describe, expect, it } from "vitest";
import { seed } from "../../__tests__/helpers";
import type { Asset, ProjectData } from "../../schemas";
import { buildSubjectImagePlan, MAX_ART_STYLE_CHARS } from "../subject-image";

/**
 * An animated Character (migration 0070): drawn in the art style the creator wrote, from a real person's photos. The
 * photos decide WHO it is; the style decides how it is drawn, so "a photograph stays a photograph" does not apply.
 */
function photo(data: ProjectData): Asset {
  const asset = {
    ...data.assets[0]!,
    id: "00000000-0000-4000-8000-0000000000a1",
    type: "image",
    purpose: "identity_ref",
    source: "upload",
    name: "photo",
    storageProvider: "local",
    objectPath: "p/a1/photo.jpg",
    mime: "image/jpeg",
    byteSize: 1000,
    checksum: "a".repeat(64),
    width: 1200,
    height: 1600,
    metadata: {},
  } as Asset;
  data.assets.push(asset);
  return asset;
}
const lines = (plan: ReturnType<typeof buildSubjectImagePlan>, key: string) =>
  plan.plan.sections.find((s) => s.key === key)?.lines ?? [];

describe("an animated Character's pictures", () => {
  it("are drawn in its style from the photos, which keep the likeness, and are never photographs", () => {
    const data = seed();
    const sean = data.characters.find((c) => c.name === "Sean")!;
    sean.artStyle = "  anime  ";
    const p = photo(data);
    const plan = buildSubjectImagePlan(data, {
      subject: { kind: "character", characterId: sean.id, intent: "portrait" },
      direction: "",
      sourceAssetIds: [p.id],
    });
    expect(plan.operation).toBe("reference");
    expect(lines(plan, "identity")[0]).toBe(
      "The same person as in the identity reference image, drawn in the art style below: keep their recognisable face shape, eyes, nose, mouth, skin tone, hair, apparent age and build, translated into the style, so anyone who knows them recognises them.",
    );
    expect(lines(plan, "hard_constraints")).toEqual([
      "Draw it as anime: a stylised illustration in that style, not a photograph, even where the reference images are photographs. Every picture of this character is in this same style.",
    ]);
    expect(plan.positive).not.toContain("a photograph stays a photograph");
    expect(plan.negative).toContain("photograph, photorealistic, live action");
    expect(plan.packageSnapshot).toMatchObject({ subject: { artStyle: "anime" } });
  });

  it("change the request's fingerprint when the style changes, and a Character without one is drawn as before", () => {
    const data = seed();
    const sean = data.characters.find((c) => c.name === "Sean")!;
    const p = photo(data);
    const input = {
      subject: { kind: "character" as const, characterId: sean.id, intent: "portrait" as const },
      direction: "",
      sourceAssetIds: [p.id],
    };
    const plain = buildSubjectImagePlan(data, input);
    expect(lines(plain, "hard_constraints")).toEqual([
      "Keep the rendering style of the reference image: a photograph stays a photograph.",
    ]);
    expect(plain.negative).not.toContain("photorealistic");
    sean.artStyle = "3D animated film";
    const animated = buildSubjectImagePlan(data, input);
    expect(animated.packageFingerprint).not.toBe(plain.packageFingerprint);
    sean.artStyle = "x".repeat(500);
    expect(
      (buildSubjectImagePlan(data, input).packageSnapshot as { subject: { artStyle: string } }).subject
        .artStyle,
    ).toHaveLength(MAX_ART_STYLE_CHARS);
  });
});

describe("a view redrawn in a Character's style, matching its views made so far", () => {
  it("sends the picture being redrawn first, then its own picture in the style, and says to match it", () => {
    const data = seed();
    const sean = data.characters.find((c) => c.name === "Sean")!;
    sean.artStyle = "Slam Dunk style";
    const actorView = photo(data);
    const drawn = {
      ...actorView,
      id: "00000000-0000-4000-8000-0000000000a2",
      checksum: "b".repeat(64),
    } as Asset;
    data.assets.push(drawn);
    const plan = buildSubjectImagePlan(
      data,
      { subject: { kind: "character", characterId: sean.id, intent: "three_quarter" }, direction: "" },
      {
        edit: {
          sourceAssetId: actorView.id,
          instruction: "Redraw this as Slam Dunk style.",
          styleAssetIds: [drawn.id],
        },
      },
    );
    expect(plan.operation).toBe("edit");
    expect(plan.references.map((r) => r.assetId)).toEqual([actorView.id, drawn.id]);
    expect(lines(plan, "continuity")[0]).toMatch(
      /^The other image after the first is Sean already drawn in this style: match its drawing style/,
    );
    expect(lines(plan, "continuity")[0]).toContain(
      "the pose, angle and framing come from the image being edited",
    );
  });

  it("the first view of its style (nothing to match yet) is the picture being redrawn alone", () => {
    const data = seed();
    const sean = data.characters.find((c) => c.name === "Sean")!;
    sean.artStyle = "Slam Dunk style";
    const actorView = photo(data);
    const plan = buildSubjectImagePlan(
      data,
      { subject: { kind: "character", characterId: sean.id, intent: "profile_right" }, direction: "" },
      {
        edit: {
          sourceAssetId: actorView.id,
          instruction: "Redraw this as Slam Dunk style.",
          styleAssetIds: [],
        },
      },
    );
    expect(plan.references.map((r) => r.assetId)).toEqual([actorView.id]);
    expect(lines(plan, "continuity")).toEqual([]);
  });

  it("an engine with room for one image only sends the picture being redrawn, and promises no match", () => {
    const data = seed();
    const sean = data.characters.find((c) => c.name === "Sean")!;
    sean.artStyle = "Slam Dunk style";
    const actorView = photo(data);
    const drawn = {
      ...actorView,
      id: "00000000-0000-4000-8000-0000000000a3",
      checksum: "c".repeat(64),
    } as Asset;
    data.assets.push(drawn);
    const plan = buildSubjectImagePlan(
      data,
      { subject: { kind: "character", characterId: sean.id, intent: "portrait" }, direction: "" },
      {
        maxReferences: 1,
        edit: {
          sourceAssetId: actorView.id,
          instruction: "Redraw this as Slam Dunk style.",
          styleAssetIds: [drawn.id],
        },
      },
    );
    expect(plan.references.map((r) => r.assetId)).toEqual([actorView.id]);
    expect(lines(plan, "continuity")).toEqual([]);
  });
});

describe("the clothes of a Character played by an Actor", () => {
  it("come from its own written notes, not from the Actor's picture (which only shows who it is)", () => {
    const data = seed();
    const sean = data.characters.find((c) => c.name === "Sean")!;
    sean.actorId = "00000000-0000-4000-8000-0000000000ff";
    sean.physicalDescription = "Black and crimson basketball jersey, number 23.";
    const p = photo(data);
    const plan = buildSubjectImagePlan(data, {
      subject: { kind: "character", characterId: sean.id, intent: "portrait" },
      direction: "",
      sourceAssetIds: [p.id],
    });
    expect(lines(plan, "wardrobe")).toEqual([
      "Clothing and hair styling as written in the notes above (this character's own), unless the direction says otherwise; only where the notes say nothing about clothing, as in the reference image.",
    ]);
  });

  it("a Character of its own keeps the clothes of its reference pictures, as before", () => {
    const data = seed();
    const sean = data.characters.find((c) => c.name === "Sean")!;
    const p = photo(data);
    const plan = buildSubjectImagePlan(data, {
      subject: { kind: "character", characterId: sean.id, intent: "portrait" },
      direction: "",
      sourceAssetIds: [p.id],
    });
    expect(lines(plan, "wardrobe")).toEqual([
      "Clothing and hair styling as in the reference image, unless the direction says otherwise.",
    ]);
  });
});

describe("a Character's first view in its style, matching the cast", () => {
  it("sends another character of the story as an example of the style only, never of the person", () => {
    const data = seed();
    const yumeko = data.characters.find((c) => c.name === "Yumeko")!;
    yumeko.artStyle = "Slam Dunk style";
    const actorView = photo(data);
    const seans = {
      ...actorView,
      id: "00000000-0000-4000-8000-0000000000b1",
      checksum: "d".repeat(64),
    } as Asset;
    data.assets.push(seans);
    const plan = buildSubjectImagePlan(
      data,
      { subject: { kind: "character", characterId: yumeko.id, intent: "portrait" }, direction: "" },
      {
        edit: {
          sourceAssetId: actorView.id,
          instruction: "Redraw this as Slam Dunk style.",
          castStyle: [{ assetId: seans.id, name: "Sean" }],
        },
      },
    );
    expect(plan.references.map((r) => r.assetId)).toEqual([actorView.id, seans.id]);
    expect(plan.references[1]!.label).toBe("Sean, another character, for the style only");
    const line = lines(plan, "continuity")[0]!;
    expect(line).toMatch(/^Sean is a different character from the same story, already drawn in this style/);
    expect(line).toContain("Take nothing else from it: not the face, hair, body, clothing or pose.");
    expect(line).toContain("Yumeko keeps the face and body of the image being edited.");
  });

  it("an engine with room for one image gets the picture being redrawn alone, and no cast line", () => {
    const data = seed();
    const yumeko = data.characters.find((c) => c.name === "Yumeko")!;
    yumeko.artStyle = "Slam Dunk style";
    const actorView = photo(data);
    const seans = {
      ...actorView,
      id: "00000000-0000-4000-8000-0000000000b2",
      checksum: "e".repeat(64),
    } as Asset;
    data.assets.push(seans);
    const plan = buildSubjectImagePlan(
      data,
      { subject: { kind: "character", characterId: yumeko.id, intent: "portrait" }, direction: "" },
      {
        maxReferences: 1,
        edit: {
          sourceAssetId: actorView.id,
          instruction: "Redraw this as Slam Dunk style.",
          castStyle: [{ assetId: seans.id, name: "Sean" }],
        },
      },
    );
    expect(plan.references.map((r) => r.assetId)).toEqual([actorView.id]);
    expect(lines(plan, "continuity")).toEqual([]);
  });
});
