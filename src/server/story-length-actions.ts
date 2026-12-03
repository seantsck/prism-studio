"use server";

import { revalidatePath } from "next/cache";
import { shotSchema, type ProjectData, type Shot } from "@/domain/schemas";
import { episodeShots } from "@/domain/shot-ready";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { getRepo, requireProjectFresh } from "./repo";
import { filmingEngine, isFilmed, storyLengthOf } from "./story-lengths";

/**
 * SHOT LENGTHS FROM THE STORY (docs/story-lengths.md): free, and never a model call. "Use the story's lengths" sets
 * each Shot not filmed yet to its story length; one Shot can be set by hand, or back to automatic (its lines, or the
 * plain silent length). A Shot already filmed is never changed here: its clip is that length.
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();

function episodeOf(data: ProjectData, form: FormData) {
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  return episode;
}

async function save(data: ProjectData, shot: Shot, ms: number | null) {
  if ((shot.targetDurationMs ?? null) === ms) return false;
  await (
    await getRepo()
  ).upsert(
    data.project.id,
    "shots",
    shotSchema.parse({ ...shot, targetDurationMs: ms, updatedAt: new Date().toISOString() }),
  );
  return true;
}

const refresh = (slug: string) => revalidatePath(`/projects/${slug}`, "layout");

async function applyStoryLengths_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const shots = episodeShots(data, episodeOf(data, form).id);
  const engine = filmingEngine(data, shots);
  if (!engine)
    throw new UserFacingError("No video engine is available on this server, so no length can be set.");
  let changed = 0;
  for (const shot of shots) {
    if (isFilmed(data, shot.id)) continue;
    if (await save(data, shot, storyLengthOf(data, shot, engine.caps).ms)) changed++;
  }
  refresh(slug);
  return {
    ok: true,
    message: changed
      ? `${changed} shot${changed === 1 ? " has" : "s have"} the length the story asks for. Filmed shots are unchanged.`
      : "Every shot not filmed yet already has the story's length.",
  };
}

async function clearStoryLengths_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  let changed = 0;
  for (const shot of episodeShots(data, episodeOf(data, form).id)) {
    if (isFilmed(data, shot.id)) continue;
    if (await save(data, shot, null)) changed++;
  }
  refresh(slug);
  return {
    ok: true,
    message: changed
      ? `${changed} shot${changed === 1 ? " is" : "s are"} back to automatic: as long as their lines, else 4 s.`
      : "Every shot not filmed yet is already automatic.",
  };
}

async function setShotLength_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const shot = data.shots.find((s) => s.id === str(form, "shotId"));
  if (!shot) throw new UserFacingError("That shot no longer exists.");
  if (isFilmed(data, shot.id))
    throw new UserFacingError("This shot is filmed: its clip is that length. Film it again to change it.");
  const raw = str(form, "ms");
  const ms = raw === "auto" ? null : Number(raw);
  if (ms !== null && (!Number.isInteger(ms) || ms < 500 || ms > 60_000))
    throw new UserFacingError("Choose one of the lengths offered.");
  await save(data, shot, ms);
  refresh(slug);
  return {
    ok: true,
    message: ms === null ? `${shot.shotCode} is back to automatic.` : `${shot.shotCode} is ${ms / 1000} s.`,
  };
}

export async function applyStoryLengths(form: FormData): Promise<ActionResult> {
  return runAction(() => applyStoryLengths_impl(form), { name: "applyStoryLengths" });
}

export async function clearStoryLengths(form: FormData): Promise<ActionResult> {
  return runAction(() => clearStoryLengths_impl(form), { name: "clearStoryLengths" });
}

export async function setShotLength(form: FormData): Promise<ActionResult> {
  return runAction(() => setShotLength_impl(form), { name: "setShotLength" });
}
