import { headingParts } from "./location-set";
import { isWearsRule } from "./look-plan";
import type { Character, CharacterLook, ProjectData, Scene } from "./schemas";

/**
 * The Shots of a whole Episode, one step: Prism plans every Scene's Shots, the creator looks them over, and they are
 * created with their Location, the people in frame and what each one wears there.
 *
 * What a character wears is decided per SCENE (a costume does not change inside a scene): the Look whose name and
 * "when it is worn" (recorded by the Looks step in the Bible: "Yumeko wears: Game uniform (all gym scenes); School
 * uniform (courtyard and gate)") best fits where the scene is set. It is a first guess the creator can change before
 * the Shots are made; a character with one Look wears it, a character with none wears nothing chosen.
 */

/** Words that say nothing about what is worn at a place. */
const STOP = new Set(
  "A AN THE AND OR OF AT IN ON TO FOR WITH ALL ANY EVERY SCENE SCENES HIGH MAIN OLD NEW BIG SMALL".split(" "),
);

/** "Gyms," → "GYM"; "GYMNASIUM" → "GYM" (so a rule about gyms fits a gymnasium). */
function word(raw: string): string {
  const w = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (w === "GYMNASIUM" || w === "GYMNASIUMS") return "GYM";
  if (w.length > 3 && w.endsWith("IES")) return `${w.slice(0, -3)}Y`;
  if (w.length > 3 && w.endsWith("S") && !w.endsWith("SS")) return w.slice(0, -1);
  return w;
}
const words = (text: string) =>
  text
    .split(/[\s/,;:.()'’-]+/)
    .map(word)
    .filter((w) => w.length > 1 && !STOP.has(w));

/** What a Look is worn for, as the Looks step recorded it in the character's "wears" rule ("" when not recorded). */
export function lookWhen(rule: string | undefined, lookName: string): string {
  if (!rule) return "";
  const at = rule.toLowerCase().indexOf(`${lookName.toLowerCase()} (`);
  if (at < 0) return "";
  const from = at + lookName.length + 2;
  let depth = 1;
  for (let i = from; i < rule.length; i++) {
    if (rule[i] === "(") depth++;
    else if (rule[i] === ")" && --depth === 0) return rule.slice(from, i).trim();
  }
  return "";
}

/**
 * The Look that best fits a scene's heading, or null when there is none to choose. The part of a place named after it
 * ("- COURTYARD") and the kind of place (its last word: "COASTAL HIGH SCHOOL GYM" is a GYM) count most; a tie goes to
 * the Look made first.
 */
export function lookForHeading(
  looks: ReadonlyArray<{ id: string; name: string; when: string }>,
  slugline: string,
): string | null {
  if (looks.length === 0) return null;
  if (looks.length === 1) return looks[0]!.id;
  const h = headingParts(slugline);
  const place = words(h.place);
  const areas = h.areas.flatMap(words);
  const weight = new Map<string, number>();
  for (const w of place) weight.set(w, 1);
  // the part of a place says more than the place it is part of ("COASTAL HIGH SCHOOL - GYMNASIUM" is a gym first)
  const kind = place.at(-1);
  if (kind) weight.set(kind, areas.length ? 2 : 3);
  for (const w of areas) weight.set(w, 3);
  let best = looks[0]!;
  let bestScore = -1;
  for (const l of looks) {
    const mine = new Set(words(`${l.name} ${l.when}`));
    let score = 0;
    for (const [w, n] of weight) if (mine.has(w)) score += n;
    if (score > bestScore) {
      best = l;
      bestScore = score;
    }
  }
  return best.id;
}

export interface SceneWardrobe {
  characterId: string;
  name: string;
  /** the Looks this character can wear in this Episode, in the order they were made */
  looks: Array<{ id: string; name: string }>;
  /** the first guess (null when the character has no Look) */
  lookId: string | null;
}

/** The Looks a character can wear in an Episode: their own, of the whole series or of this Episode. */
export function looksOf(
  data: Pick<ProjectData, "looks">,
  characterId: string,
  episodeId: string,
): CharacterLook[] {
  return data.looks.filter(
    (l) => l.characterId === characterId && (!l.episodeId || l.episodeId === episodeId),
  );
}

/** Everyone in a scene (who speaks in it, or is listed in it) with what each wears there, speakers first. */
export function sceneWardrobe(
  data: Pick<ProjectData, "characters" | "looks" | "dialogueLines" | "bible">,
  scene: Pick<Scene, "id" | "episodeId" | "slugline" | "characterIds">,
): SceneWardrobe[] {
  const speaking: string[] = [];
  for (const l of data.dialogueLines)
    if (l.sceneId === scene.id && l.characterId && !speaking.includes(l.characterId))
      speaking.push(l.characterId);
  const ids = [...new Set([...speaking, ...scene.characterIds])];
  const out: SceneWardrobe[] = [];
  for (const id of ids) {
    const c = data.characters.find((x) => x.id === id && !x.trashedAt);
    if (!c) continue;
    out.push(characterWardrobe(data, c, scene));
  }
  return out;
}

/** What one character wears in a scene. */
export function characterWardrobe(
  data: Pick<ProjectData, "looks" | "bible">,
  c: Pick<Character, "id" | "name">,
  scene: Pick<Scene, "episodeId" | "slugline">,
): SceneWardrobe {
  const looks = looksOf(data, c.id, scene.episodeId);
  const rule = data.bible.continuityRules.find((r) => isWearsRule(r, c.name));
  return {
    characterId: c.id,
    name: c.name,
    looks: looks.map((l) => ({ id: l.id, name: l.name })),
    lookId: lookForHeading(
      looks.map((l) => ({ id: l.id, name: l.name, when: lookWhen(rule, l.name) })),
      scene.slugline,
    ),
  };
}

/** Where a Scene stands in the Shots step. */
export type SceneShotStatus =
  /** it has Shots */
  | "made"
  /** Prism is planning it */
  | "planning"
  /** a plan is ready to look over and create */
  | "planned"
  /** the last plan could not be written */
  | "failed"
  /** the screenplay changed after the plan was written: plan it again */
  | "stale"
  /** nothing yet */
  | "none";

/** A Scene's newest shot list, as the step reads it. */
export interface ScenePlanState {
  id: string;
  status: "queued" | "running" | "ready" | "failed" | "applied";
  /** how many Shots the plan proposes (0 until it is written) */
  shots: number;
  /** written for the Scene's current screenplay */
  current: boolean;
}

/**
 * One Scene's status: a plan Prism is writing or one ready to look over comes first; then the Shots the Scene has
 * (a Scene with Shots is not asked to be planned again because an old plan went out of date or failed).
 */
export function sceneShotStatus(shots: number, plan: ScenePlanState | null): SceneShotStatus {
  if (plan && (plan.status === "queued" || plan.status === "running")) return "planning";
  if (plan && plan.status === "ready" && plan.current) return "planned";
  if (shots > 0) return "made";
  if (plan && plan.status === "ready") return "stale";
  if (plan && plan.status === "failed") return "failed";
  return "none";
}

/** One Scene of the Episode, as the Shots step shows it. */
export interface EpisodeShotScene {
  sceneId: string;
  number: string;
  heading: string;
  /** the Scene's own planning page (plan it alone, or again) */
  href: string;
  /** whether the Scene is set in a Location (its Shots are created there; without one they have no place) */
  placed: boolean;
  lines: number;
  shots: number;
  status: SceneShotStatus;
  /** while planning: Prism is writing this Scene's plan right now (false: it waits its turn) */
  running: boolean;
  /**
   * the newest shot list, when there is one: how many Shots creating it would make, its own page, and (once it is
   * written) those Shots in order, each with what it shows
   */
  plan: { id: string; shots: number; href: string; list: Array<{ title: string; detail: string }> } | null;
  /** Prism's cost of planning it (0 when free); null when it cannot be planned, with the reason */
  costUsd: number | null;
  reason: string | null;
  /** why the last plan could not be written, when it failed */
  failure: string | null;
  /** everyone in the scene, with the Look each would wear */
  wardrobe: SceneWardrobe[];
}

export interface EpisodeShotsState {
  scenes: EpisodeShotScene[];
  /** the writer every plan would use, and whether it is paid; null when no Scene can be planned (see `off`) */
  writer: { model: string; label: string; paid: boolean } | null;
  /** why nothing can be planned, when nothing can */
  off: string | null;
}

/** A Scene the step offers to plan: nothing usable yet, and it can be priced. */
export const canPlanScene = (s: Pick<EpisodeShotScene, "status" | "costUsd">) =>
  s.costUsd != null && (s.status === "none" || s.status === "failed" || s.status === "stale");
