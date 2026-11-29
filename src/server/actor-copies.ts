import "server-only";
import { planActorHandBack } from "@/domain/character-library";
import type { ProjectData } from "@/domain/schemas";
import { getRepo } from "./repo";

/**
 * A Character played by an Actor whose own set still holds copies of the Actor's pictures (an Actor added from the
 * library used to be copied in whole). Those copies are the Actor's: the page shows them as the Actor's references at
 * once (in memory, nothing written), and they are handed back for real when the creator makes the Character's own
 * views, so its slots are free for them. Nothing is ever deleted.
 */
async function libraryProjectId(): Promise<string | null> {
  return (await (await getRepo()).listProjects()).find((p) => p.purpose === "library")?.id ?? null;
}

async function handBackPlan(data: ProjectData, characterId: string) {
  const character = data.characters.find((c) => c.id === characterId);
  if (!character?.actorId || data.project.purpose === "library") return [];
  const projectId = await libraryProjectId();
  if (!projectId) return [];
  const repo = await getRepo();
  const slug = (await repo.listProjects()).find((p) => p.id === projectId)?.slug;
  const actor = slug
    ? (await repo.loadProject(slug))?.characters.find((c) => c.id === character.actorId)
    : null;
  return planActorHandBack(data, characterId, {
    id: character.actorId,
    name: actor?.name ?? "Actor",
    projectId,
  });
}

/** The project as the page shows it: the Actor's copies are the Actor's lent references (in memory only). */
export async function withActorCopiesLent(data: ProjectData, characterId: string): Promise<ProjectData> {
  const back = await handBackPlan(data, characterId);
  if (!back.length) return data;
  const byId = new Map(back.map((r) => [r.id, r]));
  return { ...data, identityRefs: data.identityRefs.map((r) => byId.get(r.id) ?? r) };
}

/** Writes the hand-back (the same references, changed in place). Returns how many were handed back. */
export async function handBackActorCopies(data: ProjectData, characterId: string): Promise<number> {
  const back = await handBackPlan(data, characterId);
  if (back.length) await (await getRepo()).upsertMany(data.project.id, "identityRefs", back);
  return back.length;
}
