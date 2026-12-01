import type { Character, DialogueLine, Episode, Location, ProjectData, Scene } from "./schemas";

/**
 * Getting an Episode ready to film: the places its scene headings name become Locations, and the people who speak in it
 * become Characters (or stay extras). Everything here is deterministic and free; nothing is generated.
 *
 * A screenplay names the same place and person in many ways ("COASTAL HIGH SCHOOL GYM - DAY", "... - NIGHT"; "SEAN",
 * "SEAN (CONT'D)", "SEAN (O.S.)"), so both are compared by a key with the incidental parts removed.
 */

/** "SEAN (CONT'D)" → "SEAN"; "Sean (Slam Dunk style)" → "SEAN": a name without its parentheses, quotes evened. */
export function personKey(name: string): string {
  return name
    .replace(/[’‘]/g, "'")
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

/** "INT. COASTAL HIGH SCHOOL GYM - DUSK" → "COASTAL HIGH SCHOOL GYM": the place a heading names, without the time. */
export function placeKey(slugline: string): string {
  const rest = slugline
    .replace(/[’‘]/g, "'")
    .replace(/^\s*(INT\.?\/EXT|INT|EXT|I\/E)[.\s]+/i, "")
    .trim();
  return (rest.split(/\s+[-–—]\s+/)[0] ?? "").replace(/\s+/g, " ").trim().toUpperCase();
}

/** "COASTAL HIGH SCHOOL GYM" → "Coastal High School Gym" (a place's name as it is shown). */
export function titleCase(s: string): string {
  return s
    .toLowerCase()
    .replace(/(^|[\s\-/])([a-z])/g, (_m, sep: string, c: string) => sep + c.toUpperCase());
}

const liveCharacters = (data: Pick<ProjectData, "characters">) => data.characters.filter((c) => !c.trashedAt);
const liveLocations = (data: Pick<ProjectData, "locations">) => data.locations.filter((l) => !l.trashedAt);

/**
 * Who a cue is, for the script sync and for the suggestions: the Character whose name is exactly the cue, else the one
 * the creator already linked that cue to (another line with the same cue), else the only Character whose name without
 * its parentheses is the cue ("SEAN" → "Sean (Slam Dunk style)"). A Character in the Trash is never matched.
 */
export function castMatcher(data: Pick<ProjectData, "characters" | "dialogueLines">) {
  const live = liveCharacters(data);
  const ids = new Set(live.map((c) => c.id));
  const exact = new Map(live.map((c) => [c.name.toUpperCase(), c.id]));
  const learned = new Map<string, Map<string, number>>();
  // the same, within each Episode: a cue set to one person in an Episode is that person there first
  const learnedIn = new Map<string, Map<string, number>>();
  const count = (m: Map<string, Map<string, number>>, key: string, id: string) => {
    const counts = m.get(key) ?? new Map<string, number>();
    counts.set(id, (counts.get(id) ?? 0) + 1);
    m.set(key, counts);
  };
  for (const l of data.dialogueLines) {
    if (!l.characterId || !ids.has(l.characterId)) continue;
    const key = personKey(l.speakerLabel);
    count(learned, key, l.characterId);
    count(learnedIn, `${l.episodeId}|${key}`, l.characterId);
  }
  const byKey = new Map<string, string[]>();
  for (const c of live) byKey.set(personKey(c.name), [...(byKey.get(personKey(c.name)) ?? []), c.id]);
  return (cue: string, episodeId?: string): string | null => {
    const raw = cue.toUpperCase().trim();
    if (exact.has(raw)) return exact.get(raw)!;
    const key = personKey(cue);
    if (exact.has(key)) return exact.get(key)!;
    const here = episodeId ? learnedIn.get(`${episodeId}|${key}`) : undefined;
    if (here && here.size > 0) return [...here.entries()].sort((a, b) => b[1] - a[1])[0]![0];
    const seen = learned.get(key);
    if (seen && seen.size > 0) return [...seen.entries()].sort((a, b) => b[1] - a[1])[0]![0];
    const named = byKey.get(key);
    return named && named.length === 1 ? named[0]! : null;
  };
}

/**
 * Where a heading is, for the script sync: the Location named exactly like the place, else the one another scene with
 * the same place (in any Episode) is already set to.
 */
export function placeMatcher(data: Pick<ProjectData, "locations" | "scenes">) {
  const live = liveLocations(data);
  const ids = new Set(live.map((l) => l.id));
  const byName = new Map(live.map((l) => [l.name.toUpperCase(), l.id]));
  const learned = new Map<string, string>();
  for (const s of data.scenes)
    if (s.locationId && ids.has(s.locationId) && !learned.has(placeKey(s.slugline)))
      learned.set(placeKey(s.slugline), s.locationId);
  const named = (slugline: string): string | null => byName.get(placeKey(slugline)) ?? null;
  const seen = (slugline: string): string | null => learned.get(placeKey(slugline)) ?? null;
  return Object.assign((slugline: string): string | null => named(slugline) ?? seen(slugline), {
    named,
    seen,
  });
}

export interface PrepPlace {
  key: string;
  /** "INT", "EXT" or both, as the headings say */
  intExt: string;
  scenes: Array<Pick<Scene, "id" | "sceneNumber" | "slugline">>;
  /** the Location its scenes are set to now (all of them), or null */
  current: Pick<Location, "id" | "name"> | null;
  /** what the creator is offered first */
  suggestion:
    { kind: "location"; id: string } | { kind: "same"; key: string } | { kind: "new"; name: string };
}

export interface PrepPerson {
  key: string;
  lines: number;
  scenes: number;
  /** the Character every line of it is linked to now, or null */
  current: Pick<Character, "id" | "name"> | null;
  suggestion: { kind: "character"; id: string } | { kind: "new"; name: string } | { kind: "extra" };
}

/** A person with this many lines, or in this many scenes, is offered as a Character; fewer stay extras by default. */
export const SIDE_CHARACTER_MIN_LINES = 3;

/** The places and the people of one Episode, with what to do with each (the creator decides). */
export function episodePrep(
  data: Pick<ProjectData, "scenes" | "dialogueLines" | "characters" | "locations">,
  episode: Pick<Episode, "id">,
): { places: PrepPlace[]; people: PrepPerson[] } {
  const scenes = data.scenes.filter((s) => s.episodeId === episode.id).sort((a, b) => a.order - b.order);
  const locations = liveLocations(data);
  const findPlace = placeMatcher(data);

  const places: PrepPlace[] = [];
  for (const s of scenes) {
    const key = placeKey(s.slugline);
    if (!key) continue;
    let p = places.find((x) => x.key === key);
    if (!p) {
      p = {
        key,
        intExt: s.intExt,
        scenes: [],
        current: null,
        suggestion: { kind: "new", name: titleCase(key) },
      };
      places.push(p);
    } else if (!p.intExt.split("/").includes(s.intExt)) p.intExt = `${p.intExt}/${s.intExt}`;
    p.scenes.push({ id: s.id, sceneNumber: s.sceneNumber, slugline: s.slugline });
  }
  for (const p of places) {
    const own = scenes.filter((s) => placeKey(s.slugline) === p.key).map((s) => s.locationId);
    const set = own[0] && own.every((x) => x === own[0]) ? locations.find((l) => l.id === own[0]) : undefined;
    p.current = set ? { id: set.id, name: set.name } : null;
    const known = set?.id ?? findPlace(p.scenes[0]!.slugline);
    if (known) {
      p.suggestion = { kind: "location", id: known };
      continue;
    }
    // a part of a bigger place in this Episode ("COASTAL HIGH SCHOOL COURTYARD" of "COASTAL HIGH SCHOOL", both outside)
    const whole = places
      .filter((o) => o !== p && p.key.startsWith(`${o.key} `) && o.intExt === p.intExt)
      .sort((a, b) => b.key.length - a.key.length)[0];
    if (whole) p.suggestion = { kind: "same", key: whole.key };
  }

  const lines = data.dialogueLines.filter((l) => l.episodeId === episode.id);
  const live = liveCharacters(data);
  const findCast = castMatcher(data);
  const people: PrepPerson[] = [];
  const groups = new Map<string, DialogueLine[]>();
  for (const l of lines) {
    const key = personKey(l.speakerLabel);
    if (key) groups.set(key, [...(groups.get(key) ?? []), l]);
  }
  for (const [key, ls] of groups) {
    const linked = ls[0]!.characterId;
    const all =
      linked && ls.every((l) => l.characterId === linked) ? live.find((c) => c.id === linked) : undefined;
    const match = all?.id ?? findCast(key);
    const sceneCount = new Set(ls.map((l) => l.sceneId)).size;
    people.push({
      key,
      lines: ls.length,
      scenes: sceneCount,
      current: all ? { id: all.id, name: all.name } : null,
      suggestion: match
        ? { kind: "character", id: match }
        : ls.length >= SIDE_CHARACTER_MIN_LINES || sceneCount >= 2
          ? { kind: "new", name: titleCase(key) }
          : { kind: "extra" },
    });
  }
  people.sort((a, b) => b.lines - a.lines);
  return { places, people };
}

/** The most common art style of the cast, so a new side character is drawn like the leads (or none). */
export function castArtStyle(data: Pick<ProjectData, "characters">): string | null {
  const counts = new Map<string, number>();
  for (const c of data.characters)
    if (!c.trashedAt && c.artStyle) counts.set(c.artStyle, (counts.get(c.artStyle) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}
