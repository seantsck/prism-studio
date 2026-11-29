import { describe, expect, it } from "vitest";
import { seed } from "./helpers";
import {
  ACTOR_PHOTOS_MAX,
  actorViewOf,
  planActorHandBack,
  isFromActor,
  planActorFrom,
  planActorReferences,
} from "../character-library";
import type { Asset, ProjectData } from "../schemas";

/**
 * Actors and the Characters they play: making an Actor from a Character copies its reference pictures only (the story
 * stays); linking lends a Character the Actor's six views (each tagged with its view, so a Character drawn in another
 * style redraws them view by view) and a few photos it does not have yet, never twice.
 */
let n = 0;
const ids = () => `00000000-0000-4000-9000-${String(++n).padStart(12, "0")}`;
function picture(data: ProjectData, name: string, source: Asset["source"], sum: string): Asset {
  const a = {
    ...data.assets[0]!,
    id: ids(),
    projectId: data.project.id,
    type: "image",
    purpose: "identity_ref",
    source,
    name,
    objectPath: `p/${name}.jpg`,
    checksum: sum.padStart(64, "0"),
    metadata: {},
  } as Asset;
  data.assets.push(a);
  return a;
}
function library(): ProjectData {
  const data = seed();
  return {
    ...data,
    project: { ...data.project, id: ids(), slug: "your-library", purpose: "library" },
    characters: [],
    identityRefs: [],
    looks: [],
    voiceProfiles: [],
    assets: [],
  };
}

describe("Actors", () => {
  it("an Actor made from a Character takes its reference pictures, not its story", () => {
    const drama = seed();
    const sean = drama.characters.find((c) => c.name === "Sean")!;
    const photo = picture(drama, "sean-photo", "upload", "1");
    drama.identityRefs.find((r) => r.characterId === sean.id && r.slot === "front")!.assetId = photo.id;
    sean.role = "Lead — outsider";
    const lib = library();
    const plan = planActorFrom(drama, sean.id, lib, ids, "2026-11-27T00:00:00.000Z");
    expect(plan.character).toMatchObject({
      name: "Sean",
      role: "",
      relationshipNotes: "",
      projectId: lib.project.id,
    });
    expect(plan.looks).toEqual([]);
    expect(plan.voiceProfiles).toEqual([]);
    // stored pictures (placeholders with no file are copied as empty slots, as "Use in project" does)
    const stored = plan.assets.filter((a) => a.from.objectPath);
    expect(stored.map((a) => a.from.id)).toEqual([photo.id]);
    expect(plan.identityRefs.some((r) => r.assetId === stored[0]!.to.id)).toBe(true);
    // only what the reference pictures use: no Look or voice picture travels
    const refAssets = new Set(plan.identityRefs.map((r) => r.assetId));
    expect(plan.assets.every((a) => refAssets.has(a.to.id))).toBe(true);
  });

  it("linking lends the Character the Actor's six views (tagged by view, in order), then its photos", () => {
    const drama = seed();
    const takumi = drama.characters.find((c) => c.name === "Takumi")!;
    const lib = library();
    const actorId = ids();
    lib.characters.push({ ...takumi, id: actorId, projectId: lib.project.id, name: "Ken" });
    const photo = picture(lib, "ken-photo", "upload", "b");
    lib.identityRefs.push({
      id: ids(),
      characterId: actorId,
      slot: "additional",
      assetId: photo.id,
      label: "",
      metadata: {},
      locked: false,
    });
    // the views stored in reverse order: the copy follows the studio's order regardless
    const views = ["full_body", "half_body", "right_profile", "profile", "three_quarter", "front"];
    const byView = new Map<string, string>();
    for (const [i, v] of views.entries()) {
      const a = picture(lib, `ken-${v}`, "provider_output", `v${i}`);
      byView.set(v, a.id);
      const slotted = ["front", "three_quarter", "profile", "full_body"].includes(v);
      lib.identityRefs.push({
        id: ids(),
        characterId: actorId,
        slot: slotted ? (v as "front") : "additional",
        assetId: a.id,
        label: "",
        metadata: slotted ? {} : { view: v },
        locked: true,
      });
    }
    const plan = planActorReferences(lib, actorId, drama, takumi.id, ids, "2026-11-27T00:00:00.000Z");
    const order = ["front", "three_quarter", "profile", "right_profile", "half_body", "full_body"];
    expect(plan.identityRefs.map((r) => actorViewOf(r))).toEqual([...order, null]);
    expect(plan.assets.map((a) => a.from.id)).toEqual([...order.map((v) => byView.get(v)), photo.id]);
    expect(plan.assets.every((a) => a.to.projectId === drama.project.id && a.to.objectPath === null)).toBe(
      true,
    );
    expect(plan.identityRefs[0]!.label).toBe("Ken (actor): Front");
    expect(plan.identityRefs.at(-1)!.label).toBe("Ken (actor): photo");
    expect(plan.identityRefs.every((r) => r.characterId === takumi.id && isFromActor(r))).toBe(true);
  });

  it("a picture the Character already has (same bytes, or copied before) is not copied again; a few photos at most", () => {
    const drama = seed();
    const yumeko = drama.characters.find((c) => c.name === "Yumeko")!;
    const own = picture(drama, "yumeko-photo", "upload", "c");
    drama.identityRefs.find((r) => r.characterId === yumeko.id && r.slot === "front")!.assetId = own.id;
    const lib = library();
    const actorId = ids();
    lib.characters.push({ ...yumeko, id: actorId, projectId: lib.project.id });
    // the Actor made from her: the same photo, plus eight more
    for (const [i, sum] of ["c", ...Array.from({ length: 8 }, (_, k) => `d${k}`)].entries()) {
      const p = picture(lib, `p${i}`, "upload", sum);
      lib.identityRefs.push({
        id: ids(),
        characterId: actorId,
        slot: "additional",
        assetId: p.id,
        label: "",
        metadata: {},
        locked: false,
      });
    }
    const first = planActorReferences(lib, actorId, drama, yumeko.id, ids, "2026-11-27T00:00:00.000Z");
    expect(first.assets).toHaveLength(ACTOR_PHOTOS_MAX);
    expect(first.assets.some((a) => a.from.checksum === own.checksum)).toBe(false);
    // once written, linking again adds nothing new from those
    drama.assets.push(...first.assets.map((a) => ({ ...a.to, objectPath: "copied" })));
    drama.identityRefs.push(...first.identityRefs);
    // already holding the most photos: linking again copies nothing
    const again = planActorReferences(lib, actorId, drama, yumeko.id, ids, "2026-11-27T00:00:00.000Z");
    expect(again.assets).toEqual([]);
  });
});

describe("Copies of an Actor's pictures in a Character's own set", () => {
  it("are handed back as the Actor's lent references (by view, unlocked, out of the slots and the Visual Bible)", () => {
    const drama = seed();
    const sean = drama.characters.find((c) => c.name === "Sean")!;
    const libraryId = ids();
    const actorId = ids();
    const copied = (name: string, from: string) => {
      const a = picture(drama, name, name.startsWith("photo") ? "upload" : "provider_output", name);
      a.metadata = { copiedFrom: { projectId: libraryId, assetId: from } };
      return a;
    };
    const front = copied("front", "lib-front");
    const half = copied("half", "lib-half");
    const photo = copied("photo1", "lib-photo");
    const mine = picture(drama, "mine", "upload", "m1");
    const canonical = copied("canon", "lib-front");
    drama.identityRefs = drama.identityRefs.filter((r) => r.characterId !== sean.id);
    drama.identityRefs.push(
      {
        id: ids(),
        characterId: sean.id,
        slot: "front",
        assetId: front.id,
        label: "Front",
        metadata: {},
        locked: true,
      },
      {
        id: ids(),
        characterId: sean.id,
        slot: "additional",
        assetId: half.id,
        label: "Half body",
        metadata: { view: "half_body" },
        locked: true,
      },
      {
        id: ids(),
        characterId: sean.id,
        slot: "additional",
        assetId: photo.id,
        label: "",
        metadata: {},
        locked: true,
      },
      {
        id: ids(),
        characterId: sean.id,
        slot: "additional",
        assetId: mine.id,
        label: "",
        metadata: {},
        locked: false,
      },
      {
        id: ids(),
        characterId: sean.id,
        slot: "additional",
        assetId: canonical.id,
        label: "Canonical identity",
        metadata: { visualRole: "canonical" },
        locked: true,
      },
    );
    const back = planActorHandBack(drama, sean.id, { id: actorId, name: "Sean", projectId: libraryId });
    // the four copies only (the Visual Bible's copy of the actor's canonical picture too), not the creator's own photo
    expect(back.map((r) => r.assetId)).toEqual([front.id, half.id, photo.id, canonical.id]);
    expect(back.map((r) => actorViewOf(r))).toEqual(["front", "half_body", null, null]);
    expect(back.every((r) => r.slot === "additional" && !r.locked && isFromActor(r))).toBe(true);
    expect(back.map((r) => r.label)).toEqual([
      "Sean (actor): Front",
      "Sean (actor): Half body",
      "Sean (actor): photo",
      "Sean (actor): photo",
    ]);
    // the same references, changed in place: nothing new, nothing deleted
    const before = new Set(drama.identityRefs.map((r) => r.id));
    expect(back.every((r) => before.has(r.id))).toBe(true);
    // done once: nothing left to hand back
    drama.identityRefs = drama.identityRefs.map((r) => back.find((b) => b.id === r.id) ?? r);
    expect(planActorHandBack(drama, sean.id, { id: actorId, name: "Sean", projectId: libraryId })).toEqual(
      [],
    );
  });
});
