"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { personKey, placeKey } from "@/domain/episode-prep";
import { characterSchema, locationSchema, sceneSchema, type ProjectData } from "@/domain/schemas";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { keepInLibrary } from "./character-library";
import { saveCharacterWithSize } from "./part-size";
import { getRepo, requireProjectFresh } from "./repo";

const str = (form: FormData, k: string) => String(form.get(k) ?? "").trim();
const now = () => new Date().toISOString();
const NAME_MAX = 120;
const MAX_ROWS = 200;

/** The rows a form sends: `${prefix}_key_${i}`, `${prefix}_choice_${i}`, `${prefix}_name_${i}`, in order. */
function rowsOf(form: FormData, prefix: string) {
  const out: Array<{ key: string; choice: string; name: string }> = [];
  for (let i = 0; i < MAX_ROWS; i++) {
    const key = str(form, `${prefix}_key_${i}`);
    if (!key) break;
    out.push({
      key: key.toUpperCase(),
      choice: str(form, `${prefix}_choice_${i}`),
      name: str(form, `${prefix}_name_${i}`).slice(0, NAME_MAX),
    });
  }
  return out;
}

/** The most common art style of the cast, so a new side character is drawn like the leads (or none). */
function castArtStyle(data: ProjectData): string | null {
  const counts = new Map<string, number>();
  for (const c of data.characters)
    if (!c.trashedAt && c.artStyle) counts.set(c.artStyle, (counts.get(c.artStyle) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/**
 * GET READY TO FILM: the creator's choices for one Episode's places and people are applied in one go. A new place
 * becomes a Location, a new person a supporting Character (drawn in the cast's art style); every scene of that place and
 * every line of that person in this Episode points at it, and in the other Episodes too where nothing is set yet (a
 * name means the same place or person throughout the series). Nothing is generated and nothing is charged.
 */
async function prepareEpisode_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("That episode no longer exists.");
  const repo = await getRepo();
  const places = rowsOf(form, "place");
  const people = rowsOf(form, "person");
  if (places.length === 0 && people.length === 0) throw new UserFacingError("There is nothing to set up.");

  // ── places ──
  const liveLocations = data.locations.filter((l) => !l.trashedAt);
  const madeLocations: string[] = [];
  const locationFor = new Map<string, string | null>();
  const resolve = (key: string, depth = 0): string | null => {
    if (locationFor.has(key)) return locationFor.get(key)!;
    const row = places.find((p) => p.key === key);
    if (!row || depth > places.length) return null;
    let id: string | null = null;
    if (row.choice.startsWith("loc:")) {
      id = liveLocations.find((l) => l.id === row.choice.slice(4))?.id ?? null;
      if (!id) throw new UserFacingError("One of the chosen locations no longer exists. Reload the page.");
    } else if (row.choice.startsWith("same:")) {
      id = resolve(row.choice.slice(5).toUpperCase(), depth + 1);
    } else if (row.choice === "new") {
      const name = row.name || key;
      const same = liveLocations.find((l) => l.name.toLowerCase() === name.toLowerCase());
      if (same) id = same.id;
      else {
        const location = locationSchema.parse({
          id: randomUUID(),
          projectId: data.project.id,
          name,
          description: "",
          geography: "",
          zones: [],
          entrances: [],
          lighting: "",
          recurringProps: [],
          referenceAssetIds: [],
          locked: false,
          set3d: null,
        });
        liveLocations.push(location);
        madeLocations.push(name);
        id = location.id;
      }
    }
    locationFor.set(key, id);
    return id;
  };
  for (const p of places) resolve(p.key);
  for (const l of liveLocations.filter((x) => madeLocations.includes(x.name)))
    await repo.upsert(data.project.id, "locations", l);

  // ── people ──
  const liveCharacters = data.characters.filter((c) => !c.trashedAt);
  const madeCharacters: string[] = [];
  const characterFor = new Map<string, string | null>();
  const artStyle = castArtStyle(data);
  for (const p of people) {
    if (p.choice.startsWith("char:")) {
      const c = liveCharacters.find((x) => x.id === p.choice.slice(5));
      if (!c) throw new UserFacingError("One of the chosen characters no longer exists. Reload the page.");
      characterFor.set(p.key, c.id);
    } else if (p.choice === "new") {
      const name = p.name || p.key;
      const same = liveCharacters.find((c) => c.name.toLowerCase() === name.toLowerCase());
      if (same) {
        characterFor.set(p.key, same.id);
        continue;
      }
      const character = characterSchema.parse({
        id: randomUUID(),
        projectId: data.project.id,
        name,
        role: "",
        description: "",
        personality: "",
        behaviorNotes: "",
        physicalDescription: "",
        continuityRules: [],
        signatureBehavior: "",
        relationshipNotes: "",
        partSize: "supporting",
        ...(artStyle ? { artStyle } : {}),
        createdAt: now(),
        updatedAt: now(),
      });
      await saveCharacterWithSize(data.project.id, character);
      await keepInLibrary(data.project.id, [character.id]);
      liveCharacters.push(character);
      madeCharacters.push(name);
      characterFor.set(p.key, character.id);
    } else characterFor.set(p.key, null); // an extra: no Character
  }

  // ── scenes: their place, and who is in them ──
  let scenesSet = 0;
  const castOfScene = new Map<string, Set<string>>();
  let linesSet = 0;
  for (const l of data.dialogueLines) {
    const key = personKey(l.speakerLabel);
    if (!characterFor.has(key)) continue;
    const here = l.episodeId === episode.id;
    const to = characterFor.get(key)!;
    // in this Episode the choice stands; elsewhere it only fills lines no one is set for
    if (!here && (l.characterId || !to)) continue;
    if (l.characterId !== to) {
      await repo.upsert(data.project.id, "dialogueLines", { ...l, characterId: to });
      linesSet++;
    }
    if (to) castOfScene.set(l.sceneId, (castOfScene.get(l.sceneId) ?? new Set()).add(to));
  }
  for (const s of data.scenes) {
    const key = placeKey(s.slugline);
    const here = s.episodeId === episode.id;
    let locationId = s.locationId;
    if (locationFor.has(key)) {
      const to = locationFor.get(key)!;
      if (to && (here || !s.locationId)) locationId = to;
    }
    const cast = castOfScene.get(s.id);
    const characterIds = cast ? [...new Set([...s.characterIds, ...cast])] : s.characterIds;
    if (locationId === s.locationId && characterIds.length === s.characterIds.length) continue;
    await repo.upsert(data.project.id, "scenes", sceneSchema.parse({ ...s, locationId, characterIds }));
    if (locationId !== s.locationId) scenesSet++;
  }

  revalidatePath(`/projects/${slug}`, "layout");
  const made = [
    madeLocations.length ? `${madeLocations.length} location${madeLocations.length === 1 ? "" : "s"}` : "",
    madeCharacters.length
      ? `${madeCharacters.length} character${madeCharacters.length === 1 ? "" : "s"}`
      : "",
  ].filter(Boolean);
  return {
    ok: true,
    message: `${made.length ? `Made ${made.join(" and ")}. ` : ""}${scenesSet} scene${scenesSet === 1 ? "" : "s"} placed and ${linesSet} line${linesSet === 1 ? "" : "s"} linked to who says them.`,
  };
}

export async function prepareEpisode(form: FormData): Promise<ActionResult> {
  return runAction(() => prepareEpisode_impl(form), { name: "prepareEpisode" });
}
