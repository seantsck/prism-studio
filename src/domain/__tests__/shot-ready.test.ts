import { describe, expect, it } from "vitest";
import { selectedProductionFrameFreshness } from "../production-frame";
import type { ProjectData, Shot } from "../schemas";
import {
  blockerText,
  DEFAULT_OUTDOOR_WEATHER,
  episodeShots,
  INDOOR_WEATHER,
  MAX_WEATHER,
  nameList,
  pictureBlockers,
  planEpisodeReady,
  readyPlanIsEmpty,
  readyPlanOfScene,
  readyPlanScenes,
  STILL_CAMERA,
  unvoicedLines,
  withReadyPlan,
} from "../shot-ready";
import { seed, shotByCode } from "./helpers";
import { attach, contextOf, draftFor, newUploadAsset } from "./production-frame-fixtures";

/** The seed's Shots as a plan from the script leaves them: what happens, who, how close, where; nothing else. */
function asPlanned(data: ProjectData, codes?: readonly string[]): ProjectData {
  const strip = (s: Shot): Shot => ({
    ...s,
    status: "draft",
    composition: { ...s.composition, movement: "" },
    spatial: { ...s.spatial, subjectBlocking: "", marks: [] },
    continuity: { ...s.continuity, previousShotId: null, weather: "" },
  });
  return { ...data, shots: data.shots.map((s) => (!codes || codes.includes(s.shotCode) ? strip(s) : s)) };
}

const episodeOf = (data: ProjectData) => data.episodes[0]!.id;
const names = (data: ProjectData, s: Shot) =>
  s.characters.map((c) => data.characters.find((x) => x.id === c.characterId)!.name);

describe("getting an Episode's Shots ready to be drawn", () => {
  it("fills what a planned Shot lacks, and afterwards every Shot can be drawn", () => {
    const data = asPlanned(seed());
    const ep = episodeOf(data);
    const before = episodeShots(data, ep);
    // as planned, none can be drawn: each lacks a camera movement and the weather
    for (const s of before) {
      const why = pictureBlockers(data, s.id).join(" | ");
      expect(why).toContain("Missing movement");
      expect(why).toContain("Weather not specified");
    }
    const plan = planEpisodeReady(data, ep, { outdoorWeather: "Light rain just stopped" });
    const withPeople = before.filter((s) => s.characters.length > 0).length;
    const outdoors = before.filter(
      (s) => data.scenes.find((x) => x.id === s.sceneId)!.intExt !== "INT",
    ).length;
    expect(plan.counts).toEqual({
      shots: before.length,
      links: before.length - 1,
      camera: before.length,
      blocking: withPeople,
      weather: before.length,
      outdoor: outdoors,
      dressed: 0,
      outdated: 0,
    });
    expect(outdoors).toBeGreaterThan(0);
    expect(outdoors).toBeLessThan(before.length);

    const after = withReadyPlan(data, plan);
    const ordered = episodeShots(after, ep);
    ordered.forEach((s, i) => {
      // each follows the Shot before it in the Episode's order; the first follows none
      expect(s.continuity.previousShotId).toBe(i === 0 ? null : ordered[i - 1]!.id);
      expect(s.composition.movement).toBe(STILL_CAMERA);
      const scene = after.scenes.find((x) => x.id === s.sceneId)!;
      expect(s.continuity.weather).toBe(scene.intExt === "INT" ? INDOOR_WEATHER : "Light rain just stopped");
      if (s.characters.length > 0)
        expect(s.spatial.subjectBlocking).toBe(
          `${nameList(names(after, s))} in frame, placed as the framing describes.`,
        );
      else expect(s.spatial.subjectBlocking).toBe("");
      expect(pictureBlockers(after, s.id)).toEqual([]);
    });
    // nothing else of a Shot is touched
    const a = shotByCode(data, "2B");
    const b = shotByCode(after, "2B");
    expect({ ...b, continuity: a.continuity, composition: a.composition, spatial: a.spatial }).toEqual(a);
    expect({ ...b.composition, movement: "" }).toEqual(a.composition);
    expect({ ...b.spatial, subjectBlocking: "" }).toEqual(a.spatial);
    expect({ ...b.continuity, previousShotId: null, weather: "" }).toEqual(a.continuity);
  });

  it("locks the Looks worn and the Locations used, before any picture is made", () => {
    const data = seed();
    const ep = episodeOf(data);
    const open = {
      looks: data.looks.filter((l) => !l.locked),
      locations: data.locations.filter((l) => !l.locked),
    };
    expect(open.looks.map((l) => l.name)).toEqual(["Episode 1 — Navy Dinner Suit"]);
    expect(open.locations.map((l) => l.name)).toEqual(["Hotel Hallway"]);
    expect(pictureBlockers(data, shotByCode(data, "4B").id)).toEqual([
      "Looks locked: Unlocked: Episode 1 — Navy Dinner Suit",
    ]);
    expect(pictureBlockers(data, shotByCode(data, "5A").id)).toEqual([
      'Location locked: "Hotel Hallway" is not locked',
    ]);
    const plan = planEpisodeReady(data, ep);
    expect(plan.looks.map((l) => [l.name, l.locked])).toEqual([["Episode 1 — Navy Dinner Suit", true]]);
    expect(plan.locations.map((l) => [l.name, l.locked])).toEqual([["Hotel Hallway", true]]);
    // whole records: everything but the lock is what it was
    expect({ ...plan.looks[0]!, locked: false }).toEqual(open.looks[0]);
    expect({ ...plan.locations[0]!, locked: false }).toEqual(open.locations[0]);
    const after = withReadyPlan(data, plan);
    for (const s of episodeShots(after, ep)) expect(pictureBlockers(after, s.id)).toEqual([]);
    // done once, there is nothing left to do
    expect(readyPlanIsEmpty(planEpisodeReady(after, ep))).toBe(true);
    expect(withReadyPlan(after, planEpisodeReady(after, ep))).toBe(after);
  });

  it("keeps what the creator wrote: only empty fields are filled", () => {
    const base = asPlanned(seed(), ["2B", "2C"]);
    const first = shotByCode(base, "1A");
    const data: ProjectData = {
      ...base,
      shots: base.shots.map((s) =>
        s.shotCode === "2B"
          ? {
              ...s,
              composition: { ...s.composition, movement: "Slow push-in" },
              spatial: { ...s.spatial, subjectBlocking: "Yumeko by the open door" },
              continuity: { ...s.continuity, weather: "Fog", previousShotId: first.id },
            }
          : s,
      ),
    };
    const plan = planEpisodeReady(data, episodeOf(data));
    // 2B has everything: it is not in the plan at all. 2C is filled (and 6A, which the seed leaves a bare draft).
    expect(plan.shots.map((s) => s.shotCode)).toEqual(["2C", "6A"]);
    const after = withReadyPlan(data, plan);
    const kept = shotByCode(after, "2B");
    expect(kept.composition.movement).toBe("Slow push-in");
    expect(kept.spatial.subjectBlocking).toBe("Yumeko by the open door");
    expect(kept.continuity.weather).toBe("Fog");
    // a link the creator chose stays, even where the order would say another Shot
    expect(kept.continuity.previousShotId).toBe(first.id);
    expect(shotByCode(after, "2C").continuity.previousShotId).toBe(kept.id);
  });

  it("the weather outdoors is what was typed (or Clear), trimmed and never longer than the field", () => {
    const data = asPlanned(seed(), ["1A", "3A"]);
    const ep = episodeOf(data);
    const of = (weather?: string) => {
      const after = withReadyPlan(data, planEpisodeReady(data, ep, { outdoorWeather: weather }));
      return [shotByCode(after, "1A").continuity.weather, shotByCode(after, "3A").continuity.weather];
    };
    expect(of()).toEqual([DEFAULT_OUTDOOR_WEATHER, INDOOR_WEATHER]);
    expect(of("   ")).toEqual([DEFAULT_OUTDOOR_WEATHER, INDOOR_WEATHER]);
    expect(of("  Overcast, wind off the sea ")).toEqual(["Overcast, wind off the sea", INDOOR_WEATHER]);
    expect(of("x".repeat(400))[0]).toHaveLength(MAX_WEATHER);
  });

  it("leaves a locked Shot alone, but still locks what it is drawn from", () => {
    const base = asPlanned(seed(), ["4B", "4C"]);
    const data: ProjectData = {
      ...base,
      shots: base.shots.map((s) => (s.shotCode === "4B" ? { ...s, status: "locked" } : s)),
    };
    const plan = planEpisodeReady(data, episodeOf(data));
    expect(plan.shots.map((s) => s.shotCode)).toEqual(["4C", "6A"]);
    // 4B wears the unlocked Navy Dinner Suit: the Look is locked, the Shot is not rewritten
    expect(plan.looks.map((l) => l.name)).toEqual(["Episode 1 — Navy Dinner Suit"]);
    const after = withReadyPlan(data, plan);
    expect(shotByCode(after, "4B")).toEqual(shotByCode(data, "4B"));
    expect(pictureBlockers(after, shotByCode(after, "4B").id).join(" | ")).toContain("Missing movement");
  });

  it("dresses someone who has Looks but none chosen on the Shot; someone with no Look stays as they are", () => {
    const base = asPlanned(seed(), ["6A"]);
    const shot = shotByCode(base, "6A");
    expect(shot.characters).toHaveLength(2);
    const stranger = { ...base.characters[0]!, id: "00000000-0000-4000-8000-00000000c0ac", name: "Coach" };
    const data: ProjectData = {
      ...base,
      characters: [...base.characters, stranger],
      shots: base.shots.map((s) =>
        s.id === shot.id
          ? {
              ...s,
              characters: [
                ...s.characters.map((c) => ({ ...c, lookId: null })),
                { ...s.characters[0]!, characterId: stranger.id, lookId: null },
              ],
              continuity: { ...s.continuity, characterCount: 3 },
            }
          : s,
      ),
    };
    const plan = planEpisodeReady(data, episodeOf(data));
    expect(plan.counts.dressed).toBe(2);
    const after = withReadyPlan(data, plan);
    const dressed = shotByCode(after, "6A");
    for (const c of dressed.characters.slice(0, 2)) {
      const look = after.looks.find((l) => l.id === c.lookId)!;
      expect(look.characterId).toBe(c.characterId);
      expect(look.locked).toBe(true);
    }
    expect(dressed.characters[2]).toMatchObject({ characterId: stranger.id, lookId: null });
    expect(dressed.spatial.subjectBlocking).toMatch(
      /, .+ and Coach in frame, placed as the framing describes\.$/,
    );
    // the one thing left is said in the creator's words
    expect(pictureBlockers(after, dressed.id)).toEqual(["Coach has no outfit (look) yet"]);
  });

  it("a Shot that already has its picture is not changed, and nothing is locked on its account", () => {
    const base = asPlanned(seed(), ["4B", "5A"]);
    const asset = newUploadAsset(base.project.id, { label: "frame-4B" });
    base.assets.push(asset);
    const frame = { ...draftFor(base, "4B", { asset }), version: 1 };
    const data = attach(base, [frame], frame);
    const plan = planEpisodeReady(data, episodeOf(data));
    expect(plan.shots.map((s) => s.shotCode)).toEqual(["5A", "6A"]);
    // 4B's unlocked Look is worn by no Shot still to be drawn: it stays open, and 4B's picture stays up to date
    expect(plan.looks).toEqual([]);
    expect(plan.locations.map((l) => l.name)).toEqual(["Hotel Hallway"]);
    expect(plan.counts.outdated).toBe(0);
    const after = withReadyPlan(data, plan);
    expect(shotByCode(after, "4B")).toEqual(shotByCode(data, "4B"));
    expect(selectedProductionFrameFreshness(contextOf(after, "4B")).status).toBe("fresh");
  });

  it("counts the pictures a lock would mark out of date", () => {
    const base = seed();
    // 4B has its picture, made while its Look was open; 4C is given the same Look and still needs a picture
    const navy = base.looks.find((l) => !l.locked)!;
    const b = shotByCode(base, "4B");
    const asset = newUploadAsset(base.project.id, { label: "frame-4B" });
    base.assets.push(asset);
    const frame = { ...draftFor(base, "4B", { asset }), version: 1 };
    const withFrame = attach(base, [frame], frame);
    const other = withFrame.shots.find(
      (s) => s.id !== b.id && s.characters.length === 0 && s.status !== "locked",
    )!;
    const data: ProjectData = {
      ...withFrame,
      shots: withFrame.shots.map((s) =>
        s.id === other.id
          ? {
              ...s,
              characters: [{ ...b.characters[0]!, lookId: navy.id }],
              spatial: { ...s.spatial, subjectBlocking: "At the table" },
              continuity: { ...s.continuity, characterCount: 1 },
            }
          : s,
      ),
    };
    expect(selectedProductionFrameFreshness(contextOf(data, "4B")).status).toBe("fresh");
    const plan = planEpisodeReady(data, episodeOf(data));
    expect(plan.looks.map((l) => l.id)).toEqual([navy.id]);
    expect(plan.counts.outdated).toBe(1);
    expect(selectedProductionFrameFreshness(contextOf(withReadyPlan(data, plan), "4B")).status).toBe("stale");
  });
});

describe("an Episode is got ready one Scene at a time", () => {
  it("the Scenes' parts add up to the whole plan, in story order", () => {
    const data = asPlanned(seed());
    const ep = episodeOf(data);
    const plan = planEpisodeReady(data, ep);
    const sceneIds = readyPlanScenes(data, plan, ep);
    const order = data.scenes.filter((s) => s.episodeId === ep).sort((a, b) => a.order - b.order);
    expect(sceneIds).toEqual(order.map((s) => s.id));
    const parts = sceneIds.map((id) => readyPlanOfScene(data, plan, id));
    expect(parts.flatMap((p) => p.shots.map((s) => s.id)).sort()).toEqual(plan.shots.map((s) => s.id).sort());
    expect(new Set(parts.flatMap((p) => p.looks.map((l) => l.id)))).toEqual(
      new Set(plan.looks.map((l) => l.id)),
    );
    expect(new Set(parts.flatMap((p) => p.locations.map((l) => l.id)))).toEqual(
      new Set(plan.locations.map((l) => l.id)),
    );
    // written Scene by Scene, the result is the plan's, and each Scene's Shots can be drawn as soon as it is written
    let now = data;
    for (const id of sceneIds) {
      now = withReadyPlan(now, readyPlanOfScene(now, planEpisodeReady(now, ep), id));
      for (const s of now.shots.filter((x) => x.sceneId === id))
        expect(pictureBlockers(now, s.id)).toEqual([]);
    }
    expect(readyPlanIsEmpty(planEpisodeReady(now, ep))).toBe(true);
    expect(now.shots).toEqual(withReadyPlan(data, plan).shots);
  });

  it("a Scene whose Shots are complete still gets its Look and Location locked", () => {
    const data = seed();
    const ep = episodeOf(data);
    const plan = planEpisodeReady(data, ep);
    // only 6A changes, yet the Scenes of 4B (open Look) and 5A (open Location) have something to write too
    expect(plan.shots.map((s) => s.shotCode)).toEqual(["6A"]);
    const scenes = readyPlanScenes(data, plan, ep).map(
      (id) => data.scenes.find((s) => s.id === id)!.sceneNumber,
    );
    expect(scenes).toEqual(["4", "5", "6"]);
    const four = readyPlanOfScene(data, plan, shotByCode(data, "4B").sceneId);
    expect([four.shots.length, four.looks.length, four.locations.length]).toEqual([0, 1, 0]);
    expect(readyPlanScenes(data, planEpisodeReady(withReadyPlan(data, plan), ep), ep)).toEqual([]);
  });
});

describe("what stops a picture, in the creator's words", () => {
  it("names who has no outfit; other rules keep the site's own words", () => {
    const item = (ruleId: string, label: string, detail?: string) => ({ ruleId, label, detail });
    expect(
      blockerText(item("character.look_assigned", "Every character has a Look", "No Look for Coach")),
    ).toBe("Coach has no outfit (look) yet");
    expect(
      blockerText(item("character.look_assigned", "Every character has a Look", "No Look for Coach, Ren")),
    ).toBe("Coach and Ren have no outfit (look) yet");
    expect(blockerText(item("set.location", "Location assigned", "No location"))).toBe("No location chosen");
    expect(
      blockerText(item("continuity.vehicle", "Vehicle orientation specified", "Door side missing")),
    ).toBe("Vehicle orientation specified: Door side missing");
    expect(blockerText(item("x.y", "Some rule"))).toBe("Some rule");
    expect(nameList([])).toBe("");
    expect(nameList(["Aki"])).toBe("Aki");
    expect(nameList(["Aki", "Ren", "Sora"])).toBe("Aki, Ren and Sora");
  });

  it("a picture is not asked for what only the finished clip needs", () => {
    const data = seed();
    // 6A has no duration, takes or approvals; once its details are filled in, a picture of it can be made
    const after = withReadyPlan(data, planEpisodeReady(data, episodeOf(data)));
    expect(pictureBlockers(after, shotByCode(after, "6A").id)).toEqual([]);
  });
});

describe("why a Shot with lines is better drawn after its voices", () => {
  it("choosing a take later marks a picture made before it out of date; a Shot without lines has nothing to choose", () => {
    const base = seed();
    const lineId = shotByCode(base, "6A").audio.dialogueLineIds[0]!;
    // no voice has been recorded for its line yet
    base.takes = base.takes.filter((t) => t.dialogueLineId !== lineId);
    const ready = withReadyPlan(base, planEpisodeReady(base, episodeOf(base)));
    const shot = shotByCode(ready, "6A");
    expect(unvoicedLines(ready, shot)).toBe(1);
    const asset = newUploadAsset(ready.project.id, { label: "frame-6A" });
    ready.assets.push(asset);
    const frame = { ...draftFor(ready, "6A", { asset }), version: 1 };
    const framed = attach(ready, [frame], frame);
    expect(selectedProductionFrameFreshness(contextOf(framed, "6A")).status).toBe("fresh");
    // a voice is recorded and chosen for its line
    const voiced: ProjectData = {
      ...framed,
      takes: [
        ...framed.takes,
        {
          ...framed.takes[0]!,
          id: "00000000-0000-4000-8000-0000000000aa",
          dialogueLineId: lineId,
          characterId: shot.characters[0]!.characterId,
          selected: true,
          archived: false,
        },
      ],
    };
    expect(unvoicedLines(voiced, shot)).toBe(0);
    expect(selectedProductionFrameFreshness(contextOf(voiced, "6A"))).toMatchObject({
      status: "stale",
      changedParts: ["performance"],
    });
  });
});

describe("lines with no chosen voice yet", () => {
  it("counts the Shot's lines without a selected take (an archived take does not count)", () => {
    const data = seed();
    const withLines = data.shots.find((s) => s.audio.dialogueLineIds.length > 0)!;
    const ids = withLines.audio.dialogueLineIds;
    const voiced = (selected: boolean, archived = false) => ({
      ...data,
      takes: data.takes
        .filter((t) => !ids.includes(t.dialogueLineId))
        .concat(
          ids.map((id, i) => ({
            ...data.takes[0]!,
            id: `00000000-0000-4000-8000-0000000000${String(i).padStart(2, "0")}`,
            dialogueLineId: id,
            selected,
            archived,
          })),
        ),
    });
    expect(unvoicedLines(voiced(false), withLines)).toBe(ids.length);
    expect(unvoicedLines(voiced(true, true), withLines)).toBe(ids.length);
    expect(unvoicedLines(voiced(true), withLines)).toBe(0);
    expect(unvoicedLines(data, { audio: { ...withLines.audio, dialogueLineIds: [] } })).toBe(0);
  });
});
