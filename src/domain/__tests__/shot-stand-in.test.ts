import { describe, expect, it } from "vitest";
import { selectedProductionFrameFreshness } from "../production-frame";
import type { Character, CharacterLook, ProjectData, Shot } from "../schemas";
import { castBlocking, pictureBlockers, planEpisodeReady, withReadyPlan } from "../shot-ready";
import { planStandInSwap, shotCodes, standInAdvice, undressedPeople } from "../shot-stand-in";
import { seed, shotByCode, uid } from "./helpers";
import { attach, contextOf, draftFor, newUploadAsset } from "./production-frame-fixtures";

/**
 * Someone in an Episode's Shots has no outfit. The seed's dinner (scene 4: 4A empty, 4B Takumi, 4C Yumeko; scene 6:
 * 6A Sean and Yumeko, all in the Sky-View Restaurant) is given a part the script names loosely, "Waiter", with no Look
 * at all, and the people who could be that waiter.
 */
const episodeOf = (data: ProjectData) => data.episodes[0]!.id;

function person(data: ProjectData, name: string, look?: { name: string; locked?: boolean }): Character {
  const c: Character = {
    ...data.characters[0]!,
    id: uid(`char:test:${name}`),
    name,
    role: "",
    continuityRules: [],
  };
  data.characters.push(c);
  if (look)
    data.looks.push({
      ...data.looks[0]!,
      id: uid(`look:test:${name}:${look.name}`),
      characterId: c.id,
      name: look.name,
      referenceAssetIds: [],
      locked: look.locked ?? false,
    });
  return c;
}
const lookOf = (data: ProjectData, c: Character): CharacterLook =>
  data.looks.find((l) => l.characterId === c.id)!;

/** Puts someone in a Shot as a shot plan does: no Look chosen, and the count of people kept right. */
function inShot(
  data: ProjectData,
  code: string,
  c: Character,
  extra: Partial<Shot["characters"][number]> = {},
): void {
  const s = shotByCode(data, code);
  s.characters.push({
    characterId: c.id,
    lookId: null,
    performanceNotes: "",
    expression: "",
    posture: "",
    gestures: "",
    physicalInteractions: "",
    ...extra,
  });
  s.continuity.characterCount = s.characters.length;
}
function speaks(data: ProjectData, c: Character, sceneNumber: string): void {
  const scene = data.scenes.find((s) => s.sceneNumber === sceneNumber)!;
  data.dialogueLines.push({
    ...data.dialogueLines[0]!,
    id: uid(`line:test:${c.name}:${sceneNumber}:${data.dialogueLines.length}`),
    sceneId: scene.id,
    characterId: c.id,
    speakerLabel: c.name.toUpperCase(),
  });
}
const cast = (data: ProjectData, code: string) =>
  shotByCode(data, code).characters.map(
    (c) =>
      `${data.characters.find((x) => x.id === c.characterId)?.name}:${
        data.looks.find((l) => l.id === c.lookId)?.name ?? "-"
      }`,
  );
const apply = (data: ProjectData, plan: Extract<ReturnType<typeof planStandInSwap>, { ok: true }>) =>
  withReadyPlan(data, { shots: plan.shots, looks: plan.looks, locations: [] });

/** The Waiter stands in 4B and 4C; Waiter Kenji (who speaks in scene 6, same restaurant) and Waiter Mori have Looks. */
function dinner() {
  const data = seed();
  const waiter = person(data, "Waiter");
  const kenji = person(data, "Waiter Kenji", { name: "Service uniform" });
  const mori = person(data, "Waiter Mori", { name: "Banquet uniform", locked: true });
  inShot(data, "4B", waiter);
  inShot(data, "4C", waiter);
  speaks(data, kenji, "6");
  return { data, ep: episodeOf(data), waiter, kenji, mori };
}

describe("who has no outfit in the Shots still to be drawn", () => {
  it("lists the person with their Shots in the order they are cut, and those Shots cannot be drawn", () => {
    const { data, ep, waiter } = dinner();
    const people = undressedPeople(data, ep);
    expect(people.map((p) => [p.characterId, p.name, shotCodes(p.shots), p.locked.length])).toEqual([
      [waiter.id, "Waiter", "4B and 4C", 0],
    ]);
    const after = withReadyPlan(data, planEpisodeReady(data, ep));
    for (const s of people[0]!.shots)
      expect(pictureBlockers(after, s.id)).toContain("Waiter has no outfit (look) yet");
  });

  it("does not list someone the details step will dress: they have Looks, none is chosen on the Shot yet", () => {
    const { data, ep } = dinner();
    shotByCode(data, "4C").characters[0]!.lookId = null; // Yumeko, who has her Look
    expect(undressedPeople(data, ep).map((p) => p.name)).toEqual(["Waiter"]);
    // a Look that no longer exists is no Look
    shotByCode(data, "6A").characters[0]!.lookId = uid("look:gone");
    data.looks = data.looks.filter(
      (l) => l.characterId !== shotByCode(data, "6A").characters[0]!.characterId,
    );
    expect(undressedPeople(data, ep).map((p) => [p.name, shotCodes(p.shots)])).toEqual([
      ["Waiter", "4B and 4C"],
      ["Sean", "6A"],
    ]);
  });

  it("sets a locked Shot apart, and leaves out a Shot that has its picture or whose picture is being made", () => {
    const { data, ep } = dinner();
    shotByCode(data, "4C").status = "locked";
    let [p] = undressedPeople(data, ep);
    expect([shotCodes(p!.shots), shotCodes(p!.locked)]).toEqual(["4B", "4C"]);
    [p] = undressedPeople(data, ep, { skip: new Set([shotByCode(data, "4B").id]) });
    expect([p!.shots.length, shotCodes(p!.locked)]).toEqual([0, "4C"]);

    const asset = newUploadAsset(data.project.id, { label: "frame-4B" });
    data.assets.push(asset);
    const frame = { ...draftFor(data, "4B", { asset }), version: 1 };
    const framed = attach(structuredClone(data), [frame], frame);
    [p] = undressedPeople(framed, ep);
    expect([p!.shots.length, shotCodes(p!.locked)]).toEqual([0, "4C"]);
  });
});

describe("who could be there instead", () => {
  it("suggests the one whose name holds the stand-in's and whom the story puts there, and says why", () => {
    const { data, ep, kenji } = dinner();
    const advice = standInAdvice(data, ep, undressedPeople(data, ep)[0]!);
    // the likeliest first: the name and the place, the name alone, then who is in the scene (Yumeko is in another
    // scene there as well), then the place alone
    expect(advice.choices.map((c) => c.name)).toEqual([
      "Waiter Kenji",
      "Waiter Mori",
      "Yumeko",
      "Takumi",
      "Sean",
    ]);
    expect(advice.suggested).toEqual({
      characterId: kenji.id,
      why: "Waiter Kenji speaks in other scenes at Sky-View Restaurant",
    });
  });

  it("says what puts them there: they speak in the scene, are in it, or are in other scenes at the place", () => {
    const { data, ep, kenji, mori } = dinner();
    const why = () => standInAdvice(data, ep, undressedPeople(data, ep)[0]!).suggested;
    speaks(data, kenji, "4");
    expect(why()?.why).toBe("Waiter Kenji speaks in scene 4");
    // Mori is listed in scene 4 as well: two waiters in the scene, so which one it is is the creator's to say
    data.scenes.find((s) => s.sceneNumber === "4")!.characterIds.push(mori.id);
    expect(why()).toBeNull();
    data.dialogueLines = data.dialogueLines.filter(
      (l) => l.characterId !== kenji.id || l.sceneId !== data.scenes.find((s) => s.sceneNumber === "4")!.id,
    );
    // Kenji now only speaks in another scene there; Mori is in this one
    expect(why()).toEqual({ characterId: mori.id, why: "Waiter Mori is in scene 4" });
    data.dialogueLines = data.dialogueLines.filter((l) => l.characterId !== kenji.id);
    expect(why()).toEqual({ characterId: mori.id, why: "Waiter Mori is in scene 4" });
    // listed in another scene at the same place only
    data.scenes.find((s) => s.sceneNumber === "4")!.characterIds.pop();
    data.scenes.find((s) => s.sceneNumber === "6")!.characterIds.push(mori.id);
    expect(why()).toEqual({
      characterId: mori.id,
      why: "Waiter Mori is in other scenes at Sky-View Restaurant",
    });
  });

  it("suggests nobody on a name alone, on a place alone, or when two fit equally: the creator chooses", () => {
    const { data, ep, kenji, mori } = dinner();
    const advice = () => standInAdvice(data, ep, undressedPeople(data, ep)[0]!);
    // two waiters who both speak at the restaurant
    speaks(data, mori, "6");
    expect(advice().suggested).toBeNull();
    expect(
      advice()
        .choices.slice(0, 2)
        .map((c) => c.name),
    ).toEqual(["Waiter Kenji", "Waiter Mori"]);
    // neither is placed there: the name alone is a guess
    data.dialogueLines = data.dialogueLines.filter(
      (l) => l.characterId !== kenji.id && l.characterId !== mori.id,
    );
    expect(advice().suggested).toBeNull();
    // ... even when only one of them is left: nothing in the story puts that waiter in this restaurant
    data.characters = data.characters.filter((c) => c.id !== mori.id);
    expect(advice().choices[0]!.name).toBe("Waiter Kenji");
    expect(advice().suggested).toBeNull();
    // someone the story puts there whose name does not hold the stand-in's (Takumi is in the scene) is not suggested
    data.characters = data.characters.filter((c) => c.id !== kenji.id && c.id !== mori.id);
    expect(advice().suggested).toBeNull();
    expect(advice().choices.map((c) => c.name)).toEqual(["Yumeko", "Takumi", "Sean"]);
  });

  it("offers nobody who cannot be drawn there either, who is in the Trash, or who is in every one of the Shots", () => {
    const { data, ep, kenji, mori } = dinner();
    const bare = person(data, "Waiter Abe"); // no Look
    const other = person(data, "Waiter Ito", { name: "Episode 2 uniform" });
    lookOf(data, other).episodeId = uid("episode:another"); // a Look for another Episode only
    mori.trashedAt = "2026-11-30T00:00:00.000Z";
    // Takumi is put in 4C as well: he is then in both of the Waiter's Shots
    shotByCode(data, "4C").characters.push({ ...shotByCode(data, "4B").characters[0]! });
    const names = standInAdvice(data, ep, undressedPeople(data, ep)[0]!).choices.map((c) => c.name);
    expect(names).toEqual(["Waiter Kenji", "Yumeko", "Sean"]);
    expect(names).not.toContain(bare.name);
    expect(kenji.name).toBe("Waiter Kenji");
  });
});

describe("putting someone in the stand-in's Shots instead", () => {
  it("takes the stand-in's place in each Shot, in the Look the Scene calls for, and the Shots can then be drawn", () => {
    const { data, ep, waiter, kenji } = dinner();
    // 4B: the creator directed the waiter and marked where he stands; 4C: the details step wrote who is in frame
    Object.assign(shotByCode(data, "4B").characters[1]!, { posture: "Half bow", performanceNotes: "Hovers" });
    shotByCode(data, "4B").spatial.marks = [
      { label: "Takumi", x: 0.3, y: 0.6, notes: "" },
      { label: "waiter", x: 0.8, y: 0.5, notes: "by the door" },
    ];
    shotByCode(data, "4C").spatial.subjectBlocking = castBlocking(["Yumeko", "Waiter"], true);
    const before = structuredClone(data);

    const plan = planStandInSwap(data, ep, waiter.id, kenji.id);
    if (!plan.ok) throw new Error(plan.reason);
    expect(data).toEqual(before); // planning writes nothing
    expect(plan.message).toBe("Waiter Kenji is now in 4B and 4C instead of Waiter.");
    expect([plan.wears, plan.lines, plan.left]).toEqual(["Service uniform", 0, []]);
    // his Look was open: it is locked with the change, as every Look a picture is drawn from is
    expect(plan.looks.map((l) => [l.name, l.locked])).toEqual([["Service uniform", true]]);

    const after = apply(data, plan);
    expect(cast(after, "4B")).toEqual([
      "Takumi:Episode 1 — Navy Dinner Suit",
      "Waiter Kenji:Service uniform",
    ]);
    expect(cast(after, "4C")).toEqual(["Yumeko:Episode 1 — Formal Black", "Waiter Kenji:Service uniform"]);
    // the direction and the mark are for whoever plays the part
    expect(shotByCode(after, "4B").characters[1]).toMatchObject({
      posture: "Half bow",
      performanceNotes: "Hovers",
    });
    expect(shotByCode(after, "4B").spatial.marks).toEqual([
      { label: "Takumi", x: 0.3, y: 0.6, notes: "" },
      { label: "Waiter Kenji", x: 0.8, y: 0.5, notes: "by the door" },
    ]);
    // what the creator wrote stays; the sentence the details step wrote is written again for the new people
    expect(shotByCode(after, "4B").spatial.subjectBlocking).toBe("Takumi leans back, adjusting cufflink");
    expect(shotByCode(after, "4C").spatial.subjectBlocking).toBe(
      "Yumeko and Waiter Kenji in frame, placed as the framing describes.",
    );
    for (const code of ["4B", "4C"]) expect(shotByCode(after, code).continuity.characterCount).toBe(2);

    // nothing else of those Shots changed, and no other Shot changed at all
    const rest = (s: Shot) => ({
      ...s,
      characters: null,
      spatial: { ...s.spatial, subjectBlocking: "", marks: [] },
    });
    expect(after.shots.map(rest)).toEqual(before.shots.map(rest));
    expect(plan.shots.map((s) => s.shotCode)).toEqual(["4B", "4C"]);
    expect(undressedPeople(after, ep)).toEqual([]);
    // once the details step has run (it has nothing to say about people any more), both can be drawn
    const ready = withReadyPlan(after, planEpisodeReady(after, ep));
    for (const code of ["4B", "4C"]) expect(pictureBlockers(ready, shotByCode(ready, code).id)).toEqual([]);
  });

  it("dresses them for each Scene: the Look that fits where the Scene is set", () => {
    const { data, ep, waiter, kenji } = dinner();
    data.looks.push({ ...lookOf(data, kenji), id: uid("look:test:kenji:street"), name: "Street clothes" });
    // 2C is on the hotel's canopy, outdoors: nothing about it says restaurant, so the first Look made is worn
    inShot(data, "2C", waiter);
    lookOf(data, kenji).name = "Restaurant service uniform";
    data.looks.find((l) => l.name === "Street clothes")!.name = "Canopy street clothes";
    const plan = planStandInSwap(data, ep, waiter.id, kenji.id);
    if (!plan.ok) throw new Error(plan.reason);
    const after = apply(data, plan);
    expect(cast(after, "2C").at(-1)).toBe("Waiter Kenji:Canopy street clothes");
    expect(cast(after, "4B").at(-1)).toBe("Waiter Kenji:Restaurant service uniform");
    // two outfits: neither is named as "the" outfit, and both are locked
    expect(plan.wears).toBeNull();
    expect(plan.looks.map((l) => l.name).sort()).toEqual([
      "Canopy street clothes",
      "Restaurant service uniform",
    ]);
    expect(plan.message).toBe("Waiter Kenji is now in 2C, 4B and 4C instead of Waiter.");
  });

  it("when they are already in a Shot, the stand-in simply goes, and direction given to it is kept where theirs is empty", () => {
    const { data, ep, waiter } = dinner();
    const takumi = data.characters.find((c) => c.name === "Takumi")!;
    Object.assign(shotByCode(data, "4B").characters[1]!, {
      posture: "Half bow",
      gestures: "Pours wine",
      physicalInteractions: "Sets the plate down",
    });
    const plan = planStandInSwap(data, ep, waiter.id, takumi.id);
    if (!plan.ok) throw new Error(plan.reason);
    const after = apply(data, plan);
    // 4B: Takumi was there (his own posture stays, the empty field takes the stand-in's); 4C: he takes the place
    expect(cast(after, "4B")).toEqual(["Takumi:Episode 1 — Navy Dinner Suit"]);
    expect(shotByCode(after, "4B").characters[0]).toMatchObject({
      posture: "Leaning back",
      gestures: "Adjusts cufflink",
      expression: "Smug",
      physicalInteractions: "Sets the plate down",
    });
    expect(shotByCode(after, "4B").continuity.characterCount).toBe(1);
    expect(cast(after, "4C")).toEqual([
      "Yumeko:Episode 1 — Formal Black",
      "Takumi:Episode 1 — Navy Dinner Suit",
    ]);
    expect(shotByCode(after, "4C").continuity.characterCount).toBe(2);
    expect(plan.wears).toBe("Episode 1 — Navy Dinner Suit");
  });

  it("taking the stand-in out removes them, their mark and the sentence written for them; an emptied Shot is an empty frame", () => {
    const { data, ep, waiter } = dinner();
    shotByCode(data, "4B").spatial.marks = [{ label: "Waiter", x: 0.8, y: 0.5, notes: "" }];
    // 4A had nobody: the waiter alone is put there, with the sentence the details step writes
    inShot(data, "4A", waiter);
    shotByCode(data, "4A").spatial.subjectBlocking = castBlocking(["Waiter"], true);
    const plan = planStandInSwap(data, ep, waiter.id, null);
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.message).toBe("Waiter is no longer in 4A, 4B and 4C.");
    expect([plan.looks, plan.wears]).toEqual([[], null]);
    const after = apply(data, plan);
    expect(cast(after, "4A")).toEqual([]);
    expect(shotByCode(after, "4A").continuity.characterCount).toBe(0);
    expect(shotByCode(after, "4A").spatial.subjectBlocking).toBe("");
    expect(cast(after, "4B")).toEqual(["Takumi:Episode 1 — Navy Dinner Suit"]);
    expect(shotByCode(after, "4B").spatial.marks).toEqual([]);
    expect(shotByCode(after, "4B").spatial.subjectBlocking).toBe("Takumi leans back, adjusting cufflink");
    expect(shotByCode(after, "4B").continuity.characterCount).toBe(1);
    expect(undressedPeople(after, ep)).toEqual([]);
  });

  it("leaves a count of people that was already wrong for the creator to settle", () => {
    const { data, ep, waiter, kenji } = dinner();
    shotByCode(data, "4B").continuity.characterCount = 5;
    shotByCode(data, "4C").continuity.characterCount = null;
    const swap = planStandInSwap(data, ep, waiter.id, kenji.id);
    const out = planStandInSwap(data, ep, waiter.id, null);
    if (!swap.ok || !out.ok) throw new Error("refused");
    expect(swap.shots.map((s) => s.continuity.characterCount)).toEqual([5, null]);
    expect(out.shots.map((s) => s.continuity.characterCount)).toEqual([5, null]);
  });

  it("does not change who speaks: the stand-in's lines in those Shots are counted and said", () => {
    const { data, ep, waiter, kenji } = dinner();
    speaks(data, waiter, "4");
    speaks(data, waiter, "4");
    const [a, b] = data.dialogueLines.filter((l) => l.characterId === waiter.id);
    shotByCode(data, "4B").audio.dialogueLineIds.push(a!.id);
    const one = planStandInSwap(data, ep, waiter.id, kenji.id);
    if (!one.ok) throw new Error(one.reason);
    expect(one.lines).toBe(1);
    expect(one.message).toBe(
      "Waiter Kenji is now in 4B and 4C instead of Waiter. Waiter's line in those shots is still Waiter's.",
    );
    shotByCode(data, "4C").audio.dialogueLineIds.push(b!.id);
    const two = planStandInSwap(data, ep, waiter.id, null);
    if (!two.ok) throw new Error(two.reason);
    expect(two.message).toBe(
      "Waiter is no longer in 4B and 4C. Waiter's 2 lines in those shots are still Waiter's.",
    );
    expect(two.shots.flatMap((s) => s.audio.dialogueLineIds)).toEqual(
      ["4B", "4C"].flatMap((c) => shotByCode(data, c).audio.dialogueLineIds),
    );
    expect(data.dialogueLines.filter((l) => l.characterId === waiter.id)).toHaveLength(2);
  });

  it("leaves a locked Shot as it is and says so; with only locked Shots there is nothing to do", () => {
    const { data, ep, waiter, kenji } = dinner();
    shotByCode(data, "4C").status = "locked";
    const plan = planStandInSwap(data, ep, waiter.id, kenji.id);
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.shots.map((s) => s.shotCode)).toEqual(["4B"]);
    expect(plan.left).toEqual([{ code: "4C", why: "it is locked" }]);
    expect(plan.message).toBe(
      "Waiter Kenji is now in 4B instead of Waiter. 4C is locked and was left as it is.",
    );
    shotByCode(data, "4B").status = "locked";
    expect(planStandInSwap(data, ep, waiter.id, kenji.id)).toEqual({
      ok: false,
      reason: "4B and 4C are locked: unlock them to change who is in them.",
    });
  });

  it("locks only a Look that is open, and never one whose lock would mark a chosen picture out of date", () => {
    const { data, ep, waiter, kenji, mori } = dinner();
    // Mori's Look is locked already: nothing to lock
    const withMori = planStandInSwap(data, ep, waiter.id, mori.id);
    if (!withMori.ok) throw new Error(withMori.reason);
    expect(withMori.looks).toEqual([]);

    // Kenji, in his open Look, is already in 2C, whose picture was made and chosen while that Look was open
    const c = shotByCode(data, "2C");
    c.characters.push({
      ...shotByCode(data, "4B").characters[0]!,
      characterId: kenji.id,
      lookId: lookOf(data, kenji).id,
    });
    c.continuity.characterCount = c.characters.length;
    const asset = newUploadAsset(data.project.id, { label: "frame-2C" });
    data.assets.push(asset);
    const frame = { ...draftFor(data, "2C", { asset }), version: 1 };
    const framed = attach(structuredClone(data), [frame], frame);
    expect(selectedProductionFrameFreshness(contextOf(framed, "2C")).status).toBe("fresh");
    const plan = planStandInSwap(framed, ep, waiter.id, kenji.id);
    if (!plan.ok) throw new Error(plan.reason);
    // the lock is left to the details step, which says first that it marks that picture out of date
    expect(plan.looks).toEqual([]);
    const after = apply(framed, plan);
    expect(selectedProductionFrameFreshness(contextOf(after, "2C")).status).toBe("fresh");
    const details = planEpisodeReady(after, ep);
    expect(details.looks.map((l) => l.name)).toContain("Service uniform");
    expect(details.counts.outdated).toBe(1);
    // without that picture the same change locks it
    const open = planStandInSwap(data, ep, waiter.id, kenji.id);
    expect(open.ok && open.looks.map((l) => l.name)).toEqual(["Service uniform"]);
  });

  it("refuses what cannot be done, with the reason", () => {
    const { data, ep, waiter, kenji } = dinner();
    const bare = person(data, "Waiter Abe");
    expect(planStandInSwap(data, ep, kenji.id, null)).toEqual({
      ok: false,
      reason: "Nobody in these shots is missing an outfit any more. Reload the page.",
    });
    expect(planStandInSwap(data, ep, waiter.id, waiter.id)).toEqual({
      ok: false,
      reason: "Choose someone else.",
    });
    expect(planStandInSwap(data, ep, waiter.id, uid("char:nobody"))).toEqual({
      ok: false,
      reason: "Choose one of this project's characters.",
    });
    expect(planStandInSwap(data, ep, waiter.id, bare.id)).toEqual({
      ok: false,
      reason: "Waiter Abe has no outfit (look) either: give them one on Looks first, or choose someone else.",
    });
    // a Shot whose picture is being made is not touched: with both being made there is nobody to change
    const making = new Set(["4B", "4C"].map((c) => shotByCode(data, c).id));
    expect(planStandInSwap(data, ep, waiter.id, kenji.id, { skip: making })).toMatchObject({ ok: false });
  });

  it("counts a long list of Shots instead of naming each", () => {
    const codes = (n: number) => Array.from({ length: n }, (_, i) => ({ shotCode: `1${"ABCDEFGH"[i]}` }));
    expect(shotCodes(codes(1))).toBe("1A");
    expect(shotCodes(codes(6))).toBe("1A, 1B, 1C, 1D, 1E and 1F");
    expect(shotCodes(codes(7))).toBe("7 shots");
  });
});
