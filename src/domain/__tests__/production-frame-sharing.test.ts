import { describe, expect, it } from "vitest";
import { buildSeedProject } from "../../data/seed";
import { readGenerationConfig } from "../../generation/config";
import { createRegistry } from "../../generation/registry";
import { buildShotContext } from "../context";
import { assembleGenerationPackage, type GenerationPackage } from "../generation-package";
import {
  deriveProductionFrameReferenceCandidates,
  evaluateCompatibility,
  productionFrameOverflow,
  productionFrameReferenceTiers,
} from "../generation/compatibility";
import { fitProductionFrameToModel, productionFrameInputs } from "../generation/production-frame-inputs";

/**
 * What a Shot's picture is drawn from when the Shot has more reference pictures than the model takes (pure): the
 * place's main picture is kept ahead of everything optional, and the people in the Shot share the room for their other
 * pictures. Before, optional pictures were dropped from the end of the send order, so the place's pictures went first
 * and the first person in the Shot kept all of theirs while the others kept only their essential two.
 */
interface Person {
  id: string;
  /** other identity pictures, besides the main (canonical) one */
  others: number;
  /** outfit pictures (the first is essential) */
  looks?: number;
}
interface Spec {
  people: Person[];
  /** the place: its main picture and how many other pictures (establishing views) */
  place?: { main?: boolean; others?: number };
  /** a Location View selected for the Shot */
  view?: boolean;
  productionFrame?: boolean;
  storyboard?: boolean;
  shotReferences?: number;
}

const img = (id: string) => ({ id, type: "image", objectPath: `p/${id}`, checksum: "c" });
const idsOf = (p: Person) => ({
  main: `${p.id}-main`,
  others: Array.from({ length: p.others }, (_, i) => `${p.id}-${i + 1}`),
  looks: Array.from({ length: p.looks ?? 1 }, (_, i) => `${p.id}-look${i ? i + 1 : ""}`),
});

function pkgOf(spec: Spec): GenerationPackage {
  const data = buildSeedProject();
  const shot = data.shots.find((s) => s.shotCode === "3A")!;
  const real = assembleGenerationPackage(
    buildShotContext(
      {
        ...data,
        shots: data.shots.map((s) =>
          s.id === shot.id ? { ...s, composition: { ...s.composition, aspectRatio: "16:9" } } : s,
        ),
      },
      shot.id,
    ),
    new Date("2026-12-01T00:00:00Z"),
  );
  const place = spec.place ?? {};
  const placeOthers = Array.from({ length: place.others ?? 0 }, (_, i) => `place-${i + 1}`);
  const shotRefs = Array.from({ length: spec.shotReferences ?? 0 }, (_, i) => `shot-ref-${i + 1}`);
  const all = [
    ...spec.people.flatMap((p) => {
      const x = idsOf(p);
      return [x.main, ...x.others, ...x.looks];
    }),
    "place-main",
    ...placeOthers,
    "view",
    "pf",
    "sb",
    ...shotRefs,
  ];
  return {
    ...real,
    assets: Object.fromEntries(all.map((id) => [id, img(id)])),
    characters: spec.people.map((p) => {
      const x = idsOf(p);
      return {
        ...real.characters[0]!,
        characterId: p.id,
        name: p.id.toUpperCase(),
        identityReferenceAssetIds: [x.main, ...x.others],
        canonicalIdentityAssetId: x.main,
        look: { name: "Uniform", referenceAssetIds: x.looks },
        continuityLock: undefined,
      };
    }),
    set: {
      ...real.set!,
      name: "Gym",
      referenceAssetIds: [],
      visualReferences: [
        ...(place.main === false
          ? []
          : [{ assetId: "place-main", kind: "canonical", label: "Gym canonical location" }]),
        ...placeOthers.map((assetId, i) => ({
          assetId,
          kind: "establishing",
          label: `Gym establishing view (${i + 1})`,
        })),
      ],
    },
    lighting: { ...real.lighting, referenceAssetId: null },
    references: {
      ...real.references,
      approvedStoryboardFrame: spec.storyboard ? { assetId: "sb" } : null,
      productionFrame: spec.productionFrame ? { assetId: "pf", frameId: "f1", version: 1 } : undefined,
      referenceAssetIds: shotRefs,
      locationView: spec.view ? { assetId: "view", name: "Baseline" } : undefined,
      characterContinuity: [],
    },
  } as unknown as GenerationPackage;
}

const ENV = { NODE_ENV: "test", PRISM_STUDIO_ENABLE_MOCK_PROVIDER: "1" };
const model = (max: number) => {
  const m = structuredClone(createRegistry(ENV, readGenerationConfig(ENV)).model("mock", "mock-image-1")!);
  m.capabilities.references.maxReferences = max;
  return m;
};
const sentTo = (pkg: GenerationPackage, max: number) => {
  const report = evaluateCompatibility(pkg, model(max), { purpose: "production_frame" });
  return {
    report,
    sent: report.used.references.map((r) => r.assetId),
    refused: report.errors.find((e) => e.id === "references.too_many")?.message ?? null,
    trimmed: report.ignoredFeatures.find((f) => f.id === "references.optional_trimmed") ?? null,
  };
};
/** How many of each person's pictures were sent (essential ones included). */
const perPerson = (spec: Spec, sent: string[]) =>
  Object.fromEntries(spec.people.map((p) => [p.id, sent.filter((id) => id.startsWith(`${p.id}-`)).length]));

const LEADS: Spec = {
  people: [
    { id: "yumeko", others: 6 },
    { id: "sean", others: 6 },
  ],
  place: { others: 2 },
};

describe("the place's main picture", () => {
  it("is its own tier when the Shot has no Location View; with one, the view is the Shot's picture of the place", () => {
    const tiers = Object.fromEntries(productionFrameReferenceTiers(pkgOf(LEADS)));
    expect(tiers["place-main"]).toBe("place");
    expect([tiers["place-1"], tiers["place-2"]]).toEqual(["optional", "optional"]);
    expect([tiers["yumeko-main"], tiers["yumeko-look"], tiers["yumeko-1"]]).toEqual([
      "essential",
      "essential",
      "optional",
    ]);
    // it is not counted as essential: it never makes a model refuse a Shot
    expect(productionFrameInputs(pkgOf(LEADS)).essentialCount).toBe(4);
    const viewed = Object.fromEntries(productionFrameReferenceTiers(pkgOf({ ...LEADS, view: true })));
    expect([viewed.view, viewed["place-main"]]).toEqual(["essential", "optional"]);
    // a place with no main picture: the first picture of it that would be sent stands in
    const noMain = Object.fromEntries(
      productionFrameReferenceTiers(pkgOf({ ...LEADS, place: { main: false, others: 2 } })),
    );
    expect([noMain["place-1"], noMain["place-2"]]).toEqual(["place", "optional"]);
  });

  it("two leads whose own pictures fill the model: the place's main picture is sent, and one of their other pictures gives way", () => {
    const pkg = pkgOf(LEADS);
    // 16 pictures of the two of them and 3 of the place; the model takes 16
    expect(deriveProductionFrameReferenceCandidates(pkg)).toHaveLength(19);
    const { sent, refused, trimmed, report } = sentTo(pkg, 16);
    expect(refused).toBeNull();
    expect(sent).toEqual([
      "yumeko-main",
      "sean-main",
      "yumeko-look",
      "sean-look",
      ...[1, 2, 3, 4, 5, 6].map((n) => `yumeko-${n}`),
      ...[1, 2, 3, 4, 5].map((n) => `sean-${n}`),
      "place-main",
    ]);
    expect(perPerson(LEADS, sent)).toEqual({ yumeko: 8, sean: 7 });
    // what is left out is named, as before
    expect(trimmed!.label).toBe("3 optional references not sent");
    expect(trimmed!.impact).toContain("accepts at most 16 references");
    expect(trimmed!.impact).toContain("Gym establishing view (1); Gym establishing view (2)");
    expect(trimmed!.impact).not.toContain("canonical location");
    expect(report.inputs.find((i) => i.assetId === "place-main")).toMatchObject({
      used: true,
      tier: "place",
    });
    expect(report.inputs.find((i) => i.assetId === "sean-6")).toMatchObject({
      used: false,
      tier: "optional",
    });
  });
});

describe("the people in a Shot share the room", () => {
  it("three people: each keeps the same number of other pictures, where the first used to keep all of theirs", () => {
    const spec: Spec = {
      people: [
        { id: "yumeko", others: 6 },
        { id: "sean", others: 6 },
        { id: "mitsuki", others: 4 },
      ],
      place: { others: 1 },
    };
    const { sent, refused } = sentTo(pkgOf(spec), 16);
    expect(refused).toBeNull();
    // 6 essential, the place, and 9 others: three each
    expect(perPerson(spec, sent)).toEqual({ yumeko: 5, sean: 5, mitsuki: 5 });
    expect(sent).toContain("place-main");
    expect(sent).not.toContain("place-1");
    // the send order is the one it always was: main pictures, outfits, others person by person, then the place
    expect(sent).toEqual([
      "yumeko-main",
      "sean-main",
      "mitsuki-main",
      "yumeko-look",
      "sean-look",
      "mitsuki-look",
      "yumeko-1",
      "yumeko-2",
      "yumeko-3",
      "sean-1",
      "sean-2",
      "sean-3",
      "mitsuki-1",
      "mitsuki-2",
      "mitsuki-3",
      "place-main",
    ]);
  });

  it("someone with few pictures keeps them all; the room they do not use goes to the others", () => {
    const spec: Spec = {
      people: [
        { id: "coach", others: 1 },
        { id: "yumeko", others: 8 },
      ],
      place: {},
    };
    // 4 essential + the place + room for 5: the coach's one, and four of hers
    const { sent } = sentTo(pkgOf(spec), 10);
    expect(perPerson(spec, sent)).toEqual({ coach: 3, yumeko: 6 });
    expect(sent).toContain("place-main");
    expect(sent.filter((id) => /^yumeko-\d/.test(id))).toEqual([
      "yumeko-1",
      "yumeko-2",
      "yumeko-3",
      "yumeko-4",
    ]);
  });

  it("an outfit's second picture is one of that person's other pictures, taken in their turn", () => {
    const spec: Spec = {
      people: [
        { id: "yumeko", others: 2, looks: 2 },
        { id: "sean", others: 3 },
      ],
      place: {},
    };
    // 4 essential + the place + room for 3: hers are her outfit's second picture then one more; his is one
    const { sent } = sentTo(pkgOf(spec), 8);
    expect(sent).toEqual([
      "yumeko-main",
      "sean-main",
      "yumeko-look",
      "yumeko-look2",
      "sean-look",
      "yumeko-1",
      "sean-1",
      "place-main",
    ]);
  });
});

describe("what never gives way, and what gives way last", () => {
  it("when the people's essential pictures fill the model by themselves, the place's is left out and named, and nothing is refused", () => {
    const eight: Spec = {
      people: Array.from({ length: 8 }, (_, i) => ({ id: `p${i + 1}`, others: 2 })),
      place: { others: 1 },
    };
    const { sent, refused, trimmed, report } = sentTo(pkgOf(eight), 16);
    expect(refused).toBeNull();
    expect(sent).toHaveLength(16);
    expect(sent.every((id) => /-(main|look)$/.test(id))).toBe(true);
    expect(trimmed!.impact).toContain("Gym canonical location");
    expect(report.inputs.find((i) => i.assetId === "place-main")).toMatchObject({
      used: false,
      tier: "place",
    });
    // one more person and the essentials no longer fit: refused, as before, with their count (the place is not one)
    const nine: Spec = { ...eight, people: [...eight.people, { id: "p9", others: 0 }] };
    expect(sentTo(pkgOf(nine), 16).refused).toBe(
      "This model supports 16 references, but this Shot requires 18 essential references.",
    );
  });

  it("the Shot's own pictures (its current Production Frame, the approved Storyboard) come before the people's other pictures", () => {
    const spec: Spec = {
      people: [{ id: "yumeko", others: 6 }],
      place: { others: 2 },
      productionFrame: true,
      storyboard: true,
    };
    // 2 essential + the place + both of the Shot's own pictures + room for one of hers
    expect(sentTo(pkgOf(spec), 6).sent).toEqual([
      "pf",
      "sb",
      "yumeko-main",
      "yumeko-look",
      "yumeko-1",
      "place-main",
    ]);
    // with room for one fewer, her other picture goes before the Shot's own
    expect(sentTo(pkgOf(spec), 5).sent).toEqual(["pf", "sb", "yumeko-main", "yumeko-look", "place-main"]);
    // and the place's main picture is the last of them to go
    expect(sentTo(pkgOf(spec), 3).sent).toEqual(["yumeko-main", "yumeko-look", "place-main"]);
    expect(sentTo(pkgOf(spec), 2).sent).toEqual(["yumeko-main", "yumeko-look"]);
  });

  it("what the creator attached by hand is never dropped; the place's main picture takes the room that is left", () => {
    const spec: Spec = { people: [{ id: "yumeko", others: 3 }], place: { others: 1 }, shotReferences: 2 };
    expect(sentTo(pkgOf(spec), 5).sent).toEqual([
      "yumeko-main",
      "yumeko-look",
      "place-main",
      "shot-ref-1",
      "shot-ref-2",
    ]);
    // no room beside them: the place's picture is left out, and it is still not a refusal
    const four = sentTo(pkgOf(spec), 4);
    expect(four.sent).toEqual(["yumeko-main", "yumeko-look", "shot-ref-1", "shot-ref-2"]);
    expect(four.refused).toBeNull();
  });

  it("with a selected Location View the view is essential, and the place's other pictures wait behind the people's", () => {
    const spec: Spec = { people: [{ id: "yumeko", others: 3 }], place: { others: 1 }, view: true };
    expect(sentTo(pkgOf(spec), 5).sent).toEqual([
      "yumeko-main",
      "yumeko-look",
      "yumeko-1",
      "yumeko-2",
      "view",
    ]);
    expect(sentTo(pkgOf(spec), 7).sent).toEqual([
      "yumeko-main",
      "yumeko-look",
      "yumeko-1",
      "yumeko-2",
      "yumeko-3",
      "view",
      "place-main",
    ]);
  });

  it("nothing changes while everything fits: every picture is sent, in the send order", () => {
    const pkg = pkgOf(LEADS);
    const all = deriveProductionFrameReferenceCandidates(pkg).map((c) => c.assetId);
    const { sent, trimmed } = sentTo(pkg, 19);
    expect(sent).toEqual(all);
    expect(trimmed).toBeNull();
    expect(productionFrameOverflow(pkg, [], productionFrameReferenceTiers(pkg), 16)).toEqual(new Set());
  });

  it("what a chosen model is sent and what it omits is read from the same rule (the Shot page's list)", () => {
    const fit = fitProductionFrameToModel(pkgOf(LEADS), model(16));
    expect(fit.refusal).toBeNull();
    expect(fit.sent.find((r) => r.assetId === "place-main")).toMatchObject({ tier: "place" });
    expect(fit.omitted.map((r) => r.assetId)).toEqual(["sean-6", "place-1", "place-2"]);
  });
});
