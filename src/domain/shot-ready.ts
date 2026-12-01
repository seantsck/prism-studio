import { buildShotContext, shotOrder } from "./context";
import { characterWardrobe } from "./episode-shots";
import { preflightForPurpose } from "./generation/gate";
import { runPreflight, type PreflightItem } from "./preflight";
import { selectedProductionFrameFreshness } from "./production-frame";
import type { CharacterLook, Location, ProjectData, Scene, Shot } from "./schemas";

/**
 * GETTING AN EPISODE'S SHOTS READY TO BE DRAWN. A Shot planned from the script says what happens, who is in frame,
 * how close and where. Before a picture of it can be made the site also wants, for every Shot:
 *
 *   - the Shot before it (continuity),
 *   - a camera movement,
 *   - where the people stand,
 *   - the weather,
 *   - a Look for everyone in frame, each Look locked, and the Location locked.
 *
 * Asked for one Shot at a time that is hours of typing for an episode, and every answer is already known or has an
 * obvious first value. This module fills them in, deterministically and for free:
 *
 *   previous Shot   the Shot before it in the Episode's order (only where none is set; a link the creator chose stays)
 *   movement        "Static": a still picture is drawn from a camera that does not move; a camera move is a decision
 *                   for filming, made on the Shot or by Direct with Prism
 *   blocking        who is in frame, placed as the plan's framing sentence already describes them
 *   weather         "Indoors" for an interior Scene; for the others what the creator typed once for the Episode
 *   Look            the Look the Scene calls for, for someone who has Looks but none chosen on the Shot
 *   locks           the Looks worn and the Locations used are locked: they are what the pictures are drawn from, and a
 *                   lock is part of what a picture is checked against later, so it is set BEFORE any picture is made
 *
 * Only empty fields are filled. Nothing a creator wrote is replaced, a locked Shot is left alone, and so is a Shot
 * that already has its picture (changing it would mark that picture out of date). Pure: the caller writes what
 * `planEpisodeReady` returns.
 */
export const INDOOR_WEATHER = "Indoors";
export const DEFAULT_OUTDOOR_WEATHER = "Clear";
export const STILL_CAMERA = "Static";
export const MAX_WEATHER = 120;

const filled = (s: string | null | undefined) => (s ?? "").trim().length > 0;

/** "Aki", "Aki and Ren", "Aki, Ren and Sora". */
export function nameList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The names of the people in a Shot, in the order they are assigned (someone no longer in the project has none). */
export const castNames = (
  data: Pick<ProjectData, "characters">,
  cast: ReadonlyArray<{ characterId: string }>,
): string[] =>
  cast.map((c) => data.characters.find((x) => x.id === c.characterId)?.name).filter((x): x is string => !!x);

/**
 * The blocking the details step writes for a Shot that says none: who is in frame, placed as the plan's framing
 * sentence already describes them. Kept in one place so a later change of who is in the Shot can tell this sentence
 * from one the creator wrote, and write it again for the new people (src/domain/shot-stand-in.ts).
 */
export function castBlocking(names: readonly string[], hasFraming: boolean): string {
  const who = nameList(names) || "Everyone";
  return hasFraming ? `${who} in frame, placed as the framing describes.` : `${who} in frame.`;
}

export interface EpisodeReadyPlan {
  /** the Shots that change (whole records, ready to save) */
  shots: Shot[];
  /** the Looks and Locations to lock (whole records, already `locked: true`) */
  looks: CharacterLook[];
  locations: Location[];
  counts: {
    /** Shots that change at all */
    shots: number;
    links: number;
    camera: number;
    blocking: number;
    weather: number;
    /** of those, the Shots given the weather typed for outdoors */
    outdoor: number;
    /** people given the Look their Scene calls for */
    dressed: number;
    /** pictures already chosen that a lock would mark out of date (made before their Look or Location was locked) */
    outdated: number;
  };
}

/** The Episode's Shots in the order they are cut (Scene order, then Shot order). */
export const episodeShots = (data: ProjectData, episodeId: string): Shot[] =>
  data.shots.filter((s) => s.episodeId === episodeId).sort(shotOrder(data));

/** The Shots that already have their picture (a chosen Production Frame). */
export const framedShotIds = (data: Pick<ProjectData, "productionFrameSelections">): Set<string> =>
  new Set((data.productionFrameSelections ?? []).map((s) => s.shotId));

const isOutdoors = (scene: Scene | undefined) => !!scene && scene.intExt !== "INT";

/** What getting the Episode's Shots ready would change. Empty when there is nothing left to fill in. */
export function planEpisodeReady(
  data: ProjectData,
  episodeId: string,
  opts: { outdoorWeather?: string } = {},
): EpisodeReadyPlan {
  const outdoor = (opts.outdoorWeather ?? "").trim().slice(0, MAX_WEATHER) || DEFAULT_OUTDOOR_WEATHER;
  const ordered = episodeShots(data, episodeId);
  const scenes = new Map(data.scenes.map((s) => [s.id, s]));
  const framed = framedShotIds(data);
  const counts = {
    shots: 0,
    links: 0,
    camera: 0,
    blocking: 0,
    weather: 0,
    outdoor: 0,
    dressed: 0,
    outdated: 0,
  };
  const shots: Shot[] = [];
  const lookIds = new Set<string>();
  const locationIds = new Set<string>();

  ordered.forEach((shot, i) => {
    // it has its picture: nothing about it is changed, and nothing it uses is locked on its account
    if (framed.has(shot.id)) return;
    const scene = scenes.get(shot.sceneId);
    let next = shot;
    if (shot.status !== "locked") {
      const continuity = { ...shot.continuity };
      const composition = { ...shot.composition };
      const spatial = { ...shot.spatial };
      let characters = shot.characters;
      let changed = false;
      if (i > 0 && continuity.previousShotId == null) {
        continuity.previousShotId = ordered[i - 1]!.id;
        counts.links++;
        changed = true;
      }
      if (!filled(composition.movement)) {
        composition.movement = STILL_CAMERA;
        counts.camera++;
        changed = true;
      }
      if (shot.characters.length > 0 && !filled(spatial.subjectBlocking) && spatial.marks.length === 0) {
        spatial.subjectBlocking = castBlocking(castNames(data, shot.characters), filled(composition.framing));
        counts.blocking++;
        changed = true;
      }
      if (!filled(continuity.weather)) {
        const outside = isOutdoors(scene);
        continuity.weather = outside ? outdoor : INDOOR_WEATHER;
        counts.weather++;
        if (outside) counts.outdoor++;
        changed = true;
      }
      if (scene && shot.characters.some((c) => !c.lookId)) {
        characters = shot.characters.map((c) => {
          if (c.lookId) return c;
          const who = data.characters.find((x) => x.id === c.characterId && !x.trashedAt);
          const lookId = who ? characterWardrobe(data, who, scene).lookId : null;
          if (!lookId) return c;
          counts.dressed++;
          changed = true;
          return { ...c, lookId };
        });
      }
      if (changed) {
        next = { ...shot, continuity, composition, spatial, characters };
        shots.push(next);
        counts.shots++;
      }
    }
    for (const c of next.characters) if (c.lookId) lookIds.add(c.lookId);
    if (next.spatial.locationId) locationIds.add(next.spatial.locationId);
  });

  const plan: EpisodeReadyPlan = {
    shots,
    looks: data.looks.filter((l) => lookIds.has(l.id) && !l.locked).map((l) => ({ ...l, locked: true })),
    locations: data.locations
      .filter((l) => locationIds.has(l.id) && !l.locked && !l.trashedAt)
      .map((l) => ({ ...l, locked: true })),
    counts,
  };
  counts.outdated = picturesOutdatedByLocks(data, plan, framed);
  return plan;
}

/** Shots, in any Episode, whose picture is up to date now and would not be once the plan's locks are set. */
export function picturesOutdatedByLocks(
  data: ProjectData,
  plan: Pick<EpisodeReadyPlan, "shots" | "looks" | "locations">,
  framed: ReadonlySet<string> = framedShotIds(data),
): number {
  if (plan.looks.length + plan.locations.length === 0 || framed.size === 0) return 0;
  const looks = new Set(plan.looks.map((l) => l.id));
  const locations = new Set(plan.locations.map((l) => l.id));
  const touched = data.shots.filter(
    (s) =>
      framed.has(s.id) &&
      (s.characters.some((c) => c.lookId && looks.has(c.lookId)) ||
        (!!s.spatial.locationId && locations.has(s.spatial.locationId))),
  );
  if (touched.length === 0) return 0;
  const after = withReadyPlan(data, plan);
  const fresh = (d: ProjectData, id: string) =>
    selectedProductionFrameFreshness(buildShotContext(d, id)).status === "fresh";
  return touched.filter((s) => fresh(data, s.id) && !fresh(after, s.id)).length;
}

/** Whether a plan changes anything. */
export const readyPlanIsEmpty = (p: Pick<EpisodeReadyPlan, "shots" | "looks" | "locations">) =>
  p.shots.length === 0 && p.looks.length === 0 && p.locations.length === 0;

/** The project as it would be once a plan is written (for saying what would still be missing afterwards). */
export function withReadyPlan(
  data: ProjectData,
  plan: Pick<EpisodeReadyPlan, "shots" | "looks" | "locations">,
): ProjectData {
  if (readyPlanIsEmpty(plan)) return data;
  const shots = new Map(plan.shots.map((s) => [s.id, s]));
  const looks = new Map(plan.looks.map((l) => [l.id, l]));
  const locations = new Map(plan.locations.map((l) => [l.id, l]));
  return {
    ...data,
    shots: data.shots.map((s) => shots.get(s.id) ?? s),
    looks: data.looks.map((l) => looks.get(l.id) ?? l),
    locations: data.locations.map((l) => locations.get(l.id) ?? l),
  };
}

/**
 * The part of a plan one Scene needs: its Shots that change, and the Looks and the Location its Shots still to be
 * drawn use. An Episode is got ready one Scene at a time (a request each), so every request is small and a stopped
 * run leaves whole Scenes done.
 */
export function readyPlanOfScene(
  data: ProjectData,
  plan: EpisodeReadyPlan,
  sceneId: string,
): Pick<EpisodeReadyPlan, "shots" | "looks" | "locations"> {
  const framed = framedShotIds(data);
  const changed = new Map(plan.shots.map((s) => [s.id, s]));
  const mine = data.shots
    .filter((s) => s.sceneId === sceneId && !framed.has(s.id))
    .map((s) => changed.get(s.id) ?? s);
  const lookIds = new Set(mine.flatMap((s) => s.characters.flatMap((c) => (c.lookId ? [c.lookId] : []))));
  const locationIds = new Set(mine.flatMap((s) => (s.spatial.locationId ? [s.spatial.locationId] : [])));
  return {
    shots: plan.shots.filter((s) => s.sceneId === sceneId),
    looks: plan.looks.filter((l) => lookIds.has(l.id)),
    locations: plan.locations.filter((l) => locationIds.has(l.id)),
  };
}

/** The Scenes a plan still has something to write for, in story order. */
export function readyPlanScenes(data: ProjectData, plan: EpisodeReadyPlan, episodeId: string): string[] {
  if (readyPlanIsEmpty(plan)) return [];
  return data.scenes
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.order - b.order)
    .filter((s) => !readyPlanIsEmpty(readyPlanOfScene(data, plan, s.id)))
    .map((s) => s.id);
}

/** What still stops a picture of this Shot being made (the rules a still picture is asked for; empty: it can be). */
export function pictureGate(data: ProjectData, shotId: string): PreflightItem[] {
  return preflightForPurpose(runPreflight(buildShotContext(data, shotId)), "production_frame").blockers;
}

/** A blocker in the creator's words ("Coach has no outfit (look) yet"). */
export function blockerText(b: Pick<PreflightItem, "ruleId" | "label" | "detail">): string {
  const detail = (b.detail ?? "").trim();
  if (b.ruleId === "character.look_assigned") {
    const names = detail
      .replace(/^No Look for /, "")
      .split(", ")
      .filter(Boolean);
    return `${nameList(names)} ${names.length === 1 ? "has" : "have"} no outfit (look) yet`;
  }
  if (b.ruleId === "character.assigned")
    return "Nobody is in this shot (and it is not marked as an empty frame)";
  if (b.ruleId === "set.location") return "No location chosen";
  if (b.ruleId === "story.beat") return "It does not say what happens (story beat)";
  if (b.ruleId === "continuity.time_of_day") return "Its scene has no time of day";
  return detail ? `${b.label}: ${detail}` : b.label;
}

/**
 * What still stops a picture of this Shot being made, in the creator's words. Empty: it can be drawn. The rules that
 * only matter for the finished clip (duration, voice takes, approvals, a storyboard) are not asked of a picture.
 */
export const pictureBlockers = (data: ProjectData, shotId: string): string[] =>
  pictureGate(data, shotId).map(blockerText);

/**
 * The Shot's lines that have no chosen voice take yet. A Shot's picture is checked against the chosen performance, so
 * choosing a take later marks a picture made before it out of date: such a Shot is better drawn after its voices.
 */
export function unvoicedLines(data: Pick<ProjectData, "takes">, shot: Pick<Shot, "audio">): number {
  const voiced = new Set(data.takes.filter((t) => t.selected && !t.archived).map((t) => t.dialogueLineId));
  return shot.audio.dialogueLineIds.filter((id) => !voiced.has(id)).length;
}
