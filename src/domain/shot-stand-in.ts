import { characterWardrobe, looksOf } from "./episode-shots";
import type { Character, CharacterLook, ProjectData, Scene, Shot, ShotCharacter } from "./schemas";
import { isCastLead, isRoleName } from "./supporting-cast";
import {
  castBlocking,
  castNames,
  episodeShots,
  framedShotIds,
  nameList,
  picturesOutdatedByLocks,
  planEpisodeReady,
  withReadyPlan,
} from "./shot-ready";

/**
 * SOMEONE IN AN EPISODE'S SHOTS HAS NO OUTFIT. A Shot's picture is drawn from a Look for everyone in frame, so a Shot
 * with someone who has none cannot be drawn. Nearly always that someone is a stand-in: the shot plan put a part the
 * script names loosely ("Coach") in the Shots, and the person who plays it there ("Coach Nakamura") is another
 * Character, who has their Looks. Settling it one Shot at a time is the same four clicks on every Shot.
 *
 * This module works out, for free and without asking anything:
 *
 *   who it is         everyone in the Episode's Shots still to be drawn who has no Look to wear there, with the Shots
 *   who it likely is  the Characters who could stand there instead, the likeliest first. One is SUGGESTED only when
 *                     the stand-in's name is part of theirs ("Coach" in "Coach Nakamura") or of what they are
 *                     described as ("teammate" in "Sean's rival-school teammate"), the story puts them there (they
 *                     speak or are listed in the Scene, or in other Scenes at that Location), they are not already
 *                     in one of those Shots beside the stand-in (then they are two people), and no one else fits as
 *                     well. A name alone, or a place alone, is a guess: then the creator chooses.
 *   what changes      the stand-in's place in each Shot is taken by the one chosen, in the Look that Scene calls for
 *                     (or the stand-in is taken out). The count of people follows, a blocking mark named after the
 *                     stand-in is renamed, and the blocking sentence the details step wrote is written again for the
 *                     new people. Nothing a creator wrote is replaced; a locked Shot, a Shot with its picture and a
 *                     Shot whose picture is being made are left as they are; who speaks which line is not changed.
 *                     The Look the newcomer wears there is locked (pictures are drawn from locked Looks), unless
 *                     locking it would mark a picture already chosen out of date: that is left to the details step,
 *                     which says so first.
 *
 * SOMEONE IS ON THE WRONG SIDE. The same loose naming puts a part in Shots it can be drawn in, and should not be: "a
 * teammate" in the action of one lead's scene is read as the Character "Teammate", who is the OTHER lead's teammate
 * and wears that team's uniform. Nothing stops such a Shot being drawn, so it is found here and shown as something to
 * check (`misplacedPeople`): a part named for what it is ("Teammate", "Coach"), described as one lead's ("Yumeko's
 * teammate"), in the Shots of a Scene that lead is not in while another lead is. The creator settles it with the same
 * change, Scene by Scene, or says it is right.
 *
 * Pure: the caller writes what `planStandInSwap` returns.
 */

/** Someone with no Look to wear in the Episode's Shots still to be drawn. */
export interface Undressed {
  characterId: string;
  name: string;
  /** their Shots that can be changed, in the order they are cut */
  shots: Shot[];
  /** their Shots that are locked: who is in one changes only once it is unlocked */
  locked: Shot[];
}

const MISSING = "Someone no longer in the project";

/**
 * Everyone in the Episode's Shots still to be drawn who has no Look to wear there, in the order they first appear.
 * "No Look" is judged as the pictures step judges it: once the details step has dressed everyone it can (`after`).
 * A Shot that has its picture is not listed, nor one in `skip` (its picture is being made).
 */
export function undressedPeople(
  data: ProjectData,
  episodeId: string,
  opts: { after?: ProjectData; skip?: ReadonlySet<string> } = {},
): Undressed[] {
  const after = opts.after ?? withReadyPlan(data, planEpisodeReady(data, episodeId));
  const planned = new Map(after.shots.map((s) => [s.id, s]));
  const looks = new Set(after.looks.map((l) => l.id));
  const framed = framedShotIds(data);
  const out = new Map<string, Undressed>();
  for (const shot of episodeShots(data, episodeId)) {
    if (framed.has(shot.id) || opts.skip?.has(shot.id)) continue;
    for (const c of (planned.get(shot.id) ?? shot).characters) {
      if (c.lookId && looks.has(c.lookId)) continue;
      const who =
        out.get(c.characterId) ??
        out
          .set(c.characterId, {
            characterId: c.characterId,
            name:
              [...data.characters, ...(data.trashedCharacters ?? [])].find((x) => x.id === c.characterId)
                ?.name ?? MISSING,
            shots: [],
            locked: [],
          })
          .get(c.characterId)!;
      (shot.status === "locked" ? who.locked : who.shots).push(shot);
    }
  }
  return [...out.values()];
}

/** A part in a Scene's Shots that is described as one lead's, in a Scene of another lead. */
export interface Misplaced {
  characterId: string;
  name: string;
  scene: Scene;
  /** the lead the part is described as being with, who is not in the Scene */
  lead: { id: string; name: string };
  /** why it is shown, in a sentence */
  reason: string;
  /** what the part wears in those Shots now (each Look once) */
  wears: string[];
  /** its Shots in the Scene that can be changed, in the order they are cut */
  shots: Shot[];
  /** its Shots in the Scene that are locked */
  locked: Shot[];
}

const nameWords = (name: string) =>
  name
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

const POSSESSIVE = /([\p{L}\p{N}]+)['’]s(?![\p{L}\p{N}])/gu;
const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
/** "Sean (Slam Dunk style)" → "Sean": the name a lead goes by in a sentence. */
const shortName = (name: string) => name.replace(/\s*\([^)]*\)/g, "").trim() || name;

/**
 * Whose side everyone is on: a lead is on their own; anyone else on the side of the one lead their part is described
 * as being with ("Yumeko's teammate", "Sean's practical rival-school coach"). Null when the description names no
 * lead, or more than one could be meant.
 */
export function leadSides(data: Pick<ProjectData, "characters">): (c: Character) => Character | null {
  const leads = data.characters.filter((c) => !c.trashedAt && isCastLead(c));
  const words = new Map(leads.map((c) => [c.id, new Set(nameWords(c.name))]));
  const cache = new Map<string, Character | null>();
  return (c) => {
    if (cache.has(c.id)) return cache.get(c.id)!;
    let side: Character | null = leads.find((l) => l.id === c.id) ?? null;
    if (!side)
      for (const m of c.role.matchAll(POSSESSIVE)) {
        const named = leads.filter((l) => words.get(l.id)!.has(m[1]!.toLowerCase()));
        if (named.length === 1) {
          side = named[0]!;
          break;
        }
      }
    cache.set(c.id, side);
    return side;
  };
}

/**
 * The parts that look to be on the wrong side, Scene by Scene, in story order: a Character named for what it is and
 * described as one lead's, dressed and in Shots still to be drawn of a Scene that lead is not in (does not speak in,
 * is not listed in, is in none of its Shots) while another lead is. A Scene with no lead at all says nothing about
 * sides and is never listed. Someone with no Look there is not listed either: that already stops the Shot being drawn
 * (`undressedPeople`).
 */
export function misplacedPeople(
  data: ProjectData,
  episodeId: string,
  opts: { after?: ProjectData; skip?: ReadonlySet<string> } = {},
): Misplaced[] {
  const live = data.characters.filter((c) => !c.trashedAt);
  const sideOf = leadSides(data);
  const leads = live.filter((c) => isCastLead(c));
  const parts = live.filter((c) => !isCastLead(c) && isRoleName(c.name) && sideOf(c));
  if (leads.length === 0 || parts.length === 0) return [];
  const after = opts.after ?? withReadyPlan(data, planEpisodeReady(data, episodeId));
  const planned = new Map(after.shots.map((s) => [s.id, s]));
  const looks = new Map(after.looks.map((l) => [l.id, l]));
  const framed = framedShotIds(data);
  const shots = episodeShots(data, episodeId);
  const out: Misplaced[] = [];
  for (const scene of data.scenes
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.order - b.order)) {
    const mine = shots.filter((s) => s.sceneId === scene.id);
    if (mine.length === 0) continue;
    const here = leads.filter(
      (l) =>
        scene.characterIds.includes(l.id) ||
        data.dialogueLines.some((d) => d.sceneId === scene.id && d.characterId === l.id) ||
        mine.some((s) => s.characters.some((c) => c.characterId === l.id)),
    );
    if (here.length === 0) continue;
    for (const part of parts) {
      const lead = sideOf(part)!;
      if (here.some((l) => l.id === lead.id)) continue;
      const lookOf = (s: Shot) => {
        const a = (planned.get(s.id) ?? s).characters.find((c) => c.characterId === part.id);
        return a?.lookId ? (looks.get(a.lookId) ?? null) : null;
      };
      const open = mine.filter((s) => !framed.has(s.id) && !opts.skip?.has(s.id) && lookOf(s));
      if (open.length === 0) continue;
      out.push({
        characterId: part.id,
        name: part.name,
        scene,
        lead: { id: lead.id, name: lead.name },
        reason: `${part.name} is described as “${clip(part.role.trim(), 90)}”, but ${shortName(lead.name)} is not in scene ${scene.sceneNumber}: it is ${nameList(here.map((l) => shortName(l.name)))}’s scene.`,
        wears: [...new Set(open.map((s) => lookOf(s)!.name))],
        shots: open.filter((s) => s.status !== "locked"),
        locked: open.filter((s) => s.status === "locked"),
      });
    }
  }
  return out;
}

/** Someone who could be in the Shots instead of a stand-in. */
export interface StandInChoice {
  characterId: string;
  name: string;
}

export interface StandInAdvice {
  /** the likeliest first; never the stand-in, someone with no Look for this Episode, or someone in every one already */
  choices: StandInChoice[];
  /** the one the name and the story both point at, and why in a sentence; null when the creator has to choose */
  suggested: { characterId: string; why: string } | null;
}

/**
 * Who could be in a stand-in's Shots instead, and whom the name and the story point at. `notWith`: a lead whose side
 * is not in those Shots' Scene (see `misplacedPeople`); nobody of that side is suggested.
 */
export function standInAdvice(
  data: ProjectData,
  episodeId: string,
  person: Pick<Undressed, "characterId" | "name" | "shots">,
  opts: { notWith?: string } = {},
): StandInAdvice {
  const shots = person.shots;
  if (shots.length === 0) return { choices: [], suggested: null };
  const sceneOf = new Map(data.scenes.map((s) => [s.id, s]));
  const sceneIds = new Set(shots.map((s) => s.sceneId));
  const places = new Set(
    shots.flatMap((s) => {
      const id = s.spatial.locationId ?? sceneOf.get(s.sceneId)?.locationId ?? null;
      return id ? [id] : [];
    }),
  );
  // the OTHER Scenes set at the same Location(s)
  const placeScenes = new Set(
    data.scenes
      .filter((s) => !sceneIds.has(s.id) && !!s.locationId && places.has(s.locationId))
      .map((s) => s.id),
  );
  const mine = nameWords(person.name);
  const sideOf = leadSides(data);
  const theScenes =
    sceneIds.size === 1
      ? `scene ${sceneOf.get(shots[0]!.sceneId)?.sceneNumber ?? ""}`.trim()
      : "these scenes";
  const thePlaces =
    places.size === 1
      ? (data.locations.find((l) => places.has(l.id))?.name ?? "this location")
      : "these locations";

  const roles = new Map<string, Set<string>>();
  const roleWords = (c: Character) =>
    roles.get(c.id) ?? roles.set(c.id, new Set(nameWords(c.role))).get(c.id)!;
  const ranked = data.characters
    .filter(
      (c) =>
        c.id !== person.characterId &&
        !c.trashedAt &&
        looksOf(data, c.id, episodeId).length > 0 &&
        !shots.every((s) => s.characters.some((x) => x.characterId === c.id)),
    )
    .map((c) => {
      const theirs = new Set(nameWords(c.name));
      const lines = data.dialogueLines.filter((l) => l.characterId === c.id);
      const listed = (ids: ReadonlySet<string>) =>
        data.scenes.some((s) => ids.has(s.id) && s.characterIds.includes(c.id));
      const speaksInScene = lines.some((l) => sceneIds.has(l.sceneId));
      const inScene =
        speaksInScene ||
        listed(sceneIds) ||
        data.shots.some((s) => sceneIds.has(s.sceneId) && s.characters.some((x) => x.characterId === c.id));
      const speaksAtPlace = lines.some((l) => placeScenes.has(l.sceneId));
      const atPlace =
        speaksAtPlace ||
        listed(placeScenes) ||
        data.shots.some(
          (s) =>
            !sceneIds.has(s.sceneId) &&
            !!s.spatial.locationId &&
            places.has(s.spatial.locationId) &&
            s.characters.some((x) => x.characterId === c.id),
        );
      // the part's name is in theirs ("Coach" in "Coach Nakamura"), or in what they are described as ("teammate" in
      // "Sean's rival-school teammate")
      const inName = mine.length > 0 && mine.every((w) => theirs.has(w));
      const inRole = mine.length > 0 && !inName && mine.every((w) => roleWords(c).has(w));
      // someone the plan put in a Shot BESIDE the part is someone else there: both are in frame
      const beside = shots.some((s) => s.characters.some((x) => x.characterId === c.id));
      const named = (inName || inRole) && !beside && (!opts.notWith || sideOf(c)?.id !== opts.notWith);
      return {
        c,
        named,
        // how firmly the story puts them there: in the Scene itself, in other Scenes at the place, or not at all
        placed: inScene ? 2 : atPlace ? 1 : 0,
        score: (named ? 8 : 0) + (inScene ? 4 : 0) + (atPlace ? 2 : 0) + (named && inName ? 1 : 0),
        why: inScene
          ? `${c.name} ${speaksInScene ? "speaks in" : "is in"} ${theScenes}`
          : `${c.name} ${speaksAtPlace ? "speaks" : "is"} in other scenes at ${thePlaces}`,
      };
    })
    .sort((a, b) => b.score - a.score || a.c.name.localeCompare(b.c.name));

  // suggested: the name fits, the story puts them there, and nobody else whose name fits is put there as firmly
  const named = ranked.filter((r) => r.named);
  const firmest = Math.max(0, ...named.map((r) => r.placed));
  const fits = named.filter((r) => r.placed === firmest);
  const suggested =
    firmest > 0 && fits.length === 1 ? { characterId: fits[0]!.c.id, why: fits[0]!.why } : null;
  return { choices: ranked.map((r) => ({ characterId: r.c.id, name: r.c.name })), suggested };
}

export type StandInSwap =
  | { ok: false; reason: string }
  | {
      ok: true;
      /** the Shots as they are after the change (whole records, ready to save) */
      shots: Shot[];
      /** the Looks the newcomer wears there that the change locks (whole records, already `locked: true`) */
      looks: CharacterLook[];
      /** the one Look the newcomer wears in every one of the Shots; null when it differs, or nobody comes in */
      wears: string | null;
      /** of those Shots, the ones the newcomer was in already: there the stand-in simply leaves */
      already: number;
      /** the stand-in's lines in those Shots: they stay the stand-in's */
      lines: number;
      /** Shots the stand-in is in that were left as they are, and why */
      left: Array<{ code: string; why: string }>;
      /** what was done, in a sentence */
      message: string;
    };

const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** "13A", "13A and 13B", … ; a long list is counted instead. */
export const shotCodes = (shots: ReadonlyArray<{ shotCode: string }>): string =>
  shots.length > 6 ? `${shots.length} shots` : nameList(shots.map((s) => s.shotCode));

/** One Shot with the stand-in's place taken by `to` (or nobody). */
function swapInShot(
  data: ProjectData,
  shot: Shot,
  from: { characterId: string; name: string },
  to: { character: Character; lookId: string | null } | null,
): Shot {
  const at = shot.characters.findIndex((c) => c.characterId === from.characterId);
  if (at < 0) return shot;
  const old = shot.characters[at]!;
  const there = to ? shot.characters.find((c) => c.characterId === to.character.id) : undefined;
  // what the creator directed the stand-in to do is direction for whoever plays the part there
  const direction = (mine?: ShotCharacter) => ({
    performanceNotes: mine?.performanceNotes.trim() ? mine.performanceNotes : old.performanceNotes,
    expression: mine?.expression.trim() ? mine.expression : old.expression,
    posture: mine?.posture.trim() ? mine.posture : old.posture,
    gestures: mine?.gestures.trim() ? mine.gestures : old.gestures,
    physicalInteractions: mine?.physicalInteractions.trim()
      ? mine.physicalInteractions
      : old.physicalInteractions,
  });
  const characters: ShotCharacter[] = !to
    ? shot.characters.filter((_, i) => i !== at)
    : there
      ? // already in the Shot under their own name: the stand-in simply goes
        shot.characters.filter((_, i) => i !== at).map((c) => (c === there ? { ...c, ...direction(c) } : c))
      : shot.characters.map((c, i) =>
          i === at ? { ...old, characterId: to.character.id, lookId: to.lookId } : c,
        );

  const before = castNames(data, shot.characters);
  const blocking = shot.spatial.subjectBlocking.trim();
  // the sentence the details step wrote (with or without its framing clause) is written again for the new people;
  // anything else is the creator's and stays
  const generated = blocking !== "" && [true, false].some((f) => castBlocking(before, f) === blocking);
  const subjectBlocking = !generated
    ? shot.spatial.subjectBlocking
    : characters.length === 0
      ? ""
      : castBlocking(castNames(data, characters), shot.composition.framing.trim().length > 0);
  // the stand-in's mark is the newcomer's, unless they have one of their own; with nobody coming in it goes too
  const marks = shot.spatial.marks.flatMap((m) =>
    !sameText(m.label, from.name)
      ? [m]
      : to && !shot.spatial.marks.some((x) => sameText(x.label, to.character.name))
        ? [{ ...m, label: to.character.name }]
        : [],
  );
  const declared = shot.continuity.characterCount;
  return {
    ...shot,
    characters,
    spatial: { ...shot.spatial, subjectBlocking, marks },
    continuity: {
      ...shot.continuity,
      // a count that matched who was in the Shot keeps matching; one that did not is not this change's to settle
      characterCount: declared === shot.characters.length ? characters.length : declared,
    },
  };
}

/**
 * What putting `replacementId` in a stand-in's Shots instead (null: taking the stand-in out) changes. Refused, with
 * the reason, when there is nothing to change or the one chosen cannot be drawn there either.
 *
 * Which Shots: all of the Episode's where the person has no Look (the default), or, with `shotIds`, those of the
 * given Shots the person is in, dressed or not (a part on the wrong side, settled Scene by Scene). Either way never a
 * Shot that has its picture or is in `skip`, and a locked Shot is left as it is and said.
 */
export function planStandInSwap(
  data: ProjectData,
  episodeId: string,
  characterId: string,
  replacementId: string | null,
  opts: { after?: ProjectData; skip?: ReadonlySet<string>; shotIds?: ReadonlySet<string> } = {},
): StandInSwap {
  let person: Undressed | undefined;
  if (opts.shotIds) {
    const framed = framedShotIds(data);
    const mine = episodeShots(data, episodeId).filter(
      (s) =>
        opts.shotIds!.has(s.id) &&
        !framed.has(s.id) &&
        !opts.skip?.has(s.id) &&
        s.characters.some((c) => c.characterId === characterId),
    );
    const who = data.characters.find((c) => c.id === characterId);
    if (mine.length === 0)
      return {
        ok: false,
        reason: `${who?.name ?? "That person"} is no longer in those shots. Reload the page.`,
      };
    person = {
      characterId,
      name: who?.name ?? MISSING,
      shots: mine.filter((s) => s.status !== "locked"),
      locked: mine.filter((s) => s.status === "locked"),
    };
  } else {
    person = undressedPeople(data, episodeId, opts).find((p) => p.characterId === characterId);
    if (!person)
      return {
        ok: false,
        reason: "Nobody in these shots is missing an outfit any more. Reload the page.",
      };
  }
  const lockedCodes = shotCodes(person.locked);
  if (person.shots.length === 0)
    return {
      ok: false,
      reason: `${lockedCodes} ${person.locked.length === 1 ? "is" : "are"} locked: unlock ${
        person.locked.length === 1 ? "it" : "them"
      } to change who is in ${person.locked.length === 1 ? "it" : "them"}.`,
    };

  let to: Character | null = null;
  if (replacementId) {
    to = data.characters.find((c) => c.id === replacementId && !c.trashedAt) ?? null;
    if (!to) return { ok: false, reason: "Choose one of this project's characters." };
    if (to.id === characterId) return { ok: false, reason: "Choose someone else." };
    if (looksOf(data, to.id, episodeId).length === 0)
      return {
        ok: false,
        reason: `${to.name} has no outfit (look) either: give them one on Looks first, or choose someone else.`,
      };
  }

  const sceneOf = new Map(data.scenes.map((s) => [s.id, s]));
  const wardrobe = new Map<string, string | null>();
  const lookFor = (scene: Scene | undefined): string | null => {
    if (!to || !scene) return null;
    if (!wardrobe.has(scene.id)) wardrobe.set(scene.id, characterWardrobe(data, to, scene).lookId);
    return wardrobe.get(scene.id) ?? null;
  };
  const worn = new Set<string>();
  const already = to
    ? person.shots.filter((s) => s.characters.some((c) => c.characterId === to!.id)).length
    : 0;
  const shots = person.shots.map((shot) => {
    const lookId = lookFor(sceneOf.get(shot.sceneId));
    const next = swapInShot(data, shot, person, to ? { character: to, lookId } : null);
    // (the Look they wear there: their own already, when they were in the Shot)
    const mine = to ? next.characters.find((c) => c.characterId === to!.id)?.lookId : null;
    if (mine) worn.add(mine);
    return next;
  });

  // the Looks the newcomer wears there are locked with the change, as the details step locks every Look a Shot is
  // drawn from; one whose lock would mark a picture already chosen out of date is left to that step, which says so
  const changed = new Map(shots.map((s) => [s.id, s]));
  const swapped: ProjectData = { ...data, shots: data.shots.map((s) => changed.get(s.id) ?? s) };
  const looks = data.looks
    .filter((l) => worn.has(l.id) && !l.locked)
    .map((l) => ({ ...l, locked: true }))
    .filter((l) => picturesOutdatedByLocks(swapped, { shots: [], looks: [l], locations: [] }) === 0);

  const lineIds = new Set(person.shots.flatMap((s) => s.audio.dialogueLineIds));
  const lines = data.dialogueLines.filter((l) => l.characterId === characterId && lineIds.has(l.id)).length;
  const left = person.locked.map((s) => ({ code: s.shotCode, why: "it is locked" }));
  const where = shotCodes(person.shots);
  const wornNames = [...worn].map((id) => data.looks.find((l) => l.id === id)?.name ?? "");
  const those = person.shots.length === 1 ? "that shot" : "those shots";
  return {
    ok: true,
    shots,
    looks,
    wears: wornNames.length === 1 ? wornNames[0]! : null,
    already,
    lines,
    left,
    message: [
      to
        ? `${to.name} is now in ${where} instead of ${person.name}.`
        : `${person.name} is no longer in ${where}.`,
      lines
        ? `${person.name}'s ${lines === 1 ? "line" : `${lines} lines`} in ${those} ${lines === 1 ? "is" : "are"} still ${person.name}'s.`
        : "",
      left.length
        ? `${lockedCodes} ${left.length === 1 ? "is" : "are"} locked and ${left.length === 1 ? "was" : "were"} left as ${left.length === 1 ? "it is" : "they are"}.`
        : "",
    ]
      .filter(Boolean)
      .join(" "),
  };
}
