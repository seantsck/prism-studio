"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { GenerationSubmitError } from "@/data/generation-repository";
import { MUSIC_DESCRIPTION_MAX, musicDescriptionFor, sceneLengthFor } from "@/domain/music";
import { userPrice } from "@/domain/pricing/user-price";
import { sceneSchema, type ProjectData } from "@/domain/schemas";
import { prepareMusic, type MusicWork } from "@/generation/music-submission";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { musicAttempts } from "./episode-music";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";
import { getRepo, requireProjectFresh } from "./repo";

/**
 * MUSIC FOR EACH SCENE (docs/music.md): one quoted price for the scenes asked for, one confirmation, then each scene's
 * music on the existing queue at the price confirmed; and the scene's choice (its own, another scene's, or none), free.
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const refresh = (slug: string) => revalidatePath(`/projects/${slug}`, "layout");
const NEEDS_0075 = "Music needs a one-time database update (migration 0075) that has not been applied yet.";
const LATER = new Set(["project_busy", "throttled"]);

export interface MusicQuote {
  ok: true;
  scenes: Array<{ id: string; usd: number; ms: number }>;
  skipped: Array<{ id: string; why: string }>;
}

export interface MakeMusicResult {
  ok: true;
  started: string[];
  waiting: string[];
  skipped: Array<{ id: string; why: string }>;
  message: string;
}

/** The words the creator edited, by scene (a JSON object in the form). */
function textsOf(form: FormData): Record<string, string> {
  try {
    const raw = JSON.parse(str(form, "texts") || "{}") as unknown;
    if (!raw || typeof raw !== "object") return {};
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>)
        .filter(([, v]) => typeof v === "string" && v.trim())
        .map(([k, v]) => [k, (v as string).trim().slice(0, MUSIC_DESCRIPTION_MAX)]),
    );
  } catch {
    return {};
  }
}

const missing = (err: unknown) => (err as { code?: string }).code === "42703";

/** What would be made: each scene asked for (always named: music is made only where the creator asks for it). */
async function planOf(form: FormData, data: ProjectData) {
  const episodeId = str(form, "episodeId");
  if (!data.episodes.some((e) => e.id === episodeId))
    throw new UserFacingError("Choose one of this project's Episodes.");
  const asked = str(form, "sceneIds").split(",").filter(Boolean);
  if (asked.length === 0) throw new UserFacingError("Choose which scenes get music.");
  const texts = textsOf(form);
  let by: Awaited<ReturnType<typeof musicAttempts>>["by"];
  try {
    by = (await musicAttempts(data.project.id)).by;
  } catch (err) {
    if (missing(err)) throw new UserFacingError(NEEDS_0075);
    throw err;
  }
  const registry = getRegistry();
  const config = getGenerationConfig();
  const todo: Array<{ id: string; work: MusicWork; usd: number }> = [];
  const skipped: Array<{ id: string; why: string }> = [];
  for (const id of asked) {
    const scene = data.scenes.find((s) => s.id === id && s.episodeId === episodeId);
    if (!scene) {
      skipped.push({ id, why: "that scene is not in this episode" });
      continue;
    }
    const views = by.get(id) ?? [];
    if (views.some((v) => v.attempt.status === "queued" || v.attempt.status === "running")) continue;
    const text = texts[id] || (views[0]?.attempt.prompt ?? "").trim() || musicDescriptionFor(scene, data);
    const work: MusicWork = { sceneId: id, text, durationMs: sceneLengthFor(data, id).ms };
    const priced = prepareMusic({ data, work, registry, userId: null, idempotencyKey: "price-only", config });
    if (!priced.ok) skipped.push({ id, why: priced.reasons[0] ?? "it cannot be made" });
    else todo.push({ id, work, usd: priced.estimate.amount ?? 0 });
  }
  return { todo, skipped };
}

async function quoteMusic_impl(form: FormData): Promise<MusicQuote | ActionResult> {
  const data = await requireProjectFresh(str(form, "projectSlug"));
  const { todo, skipped } = await planOf(form, data);
  return { ok: true, scenes: todo.map((t) => ({ id: t.id, usd: t.usd, ms: t.work.durationMs })), skipped };
}

async function submit(data: ProjectData, work: MusicWork, key: string) {
  const user = await requireUser();
  const prepared = prepareMusic({
    data,
    work,
    registry: getRegistry(),
    userId: user.kind === "supabase" ? user.id : null,
    idempotencyKey: key,
    config: getGenerationConfig(),
  });
  if (!prepared.ok)
    return { ok: false as const, why: prepared.reasons.slice(0, 2).join(" · "), later: false };
  try {
    await (await getGenerationRepo()).createSubjectImageAttempt(prepared.input);
    return { ok: true as const };
  } catch (err) {
    if (err instanceof GenerationSubmitError || (err as { name?: string }).name === "GenerationSubmitError") {
      const code = (err as GenerationSubmitError).code;
      return { ok: false as const, why: (err as Error).message, later: LATER.has(code) };
    }
    const pg = (err as { code?: string }).code;
    if (pg === "42703" || pg === "23514") throw new UserFacingError(NEEDS_0075);
    throw err;
  }
}

async function makeMusic_impl(form: FormData): Promise<MakeMusicResult | ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const { todo, skipped } = await planOf(form, data);
  const total = todo.reduce((s, t) => s + t.usd, 0);
  const raw = str(form, "confirmedTotalUsd");
  const n = Number(raw);
  if (total > 0 && (!raw || !Number.isFinite(n) || n + 1e-9 < total))
    throw new UserFacingError(
      `The price is now $${(userPrice(total) ?? 0).toFixed(2)}. Reload the page to see it, then confirm again. Nothing was started.`,
    );
  const generation = await getGenerationRepo();
  const active = await generation.listActiveProjectJobs(data.project.id);
  let free = Math.max(0, getGenerationConfig().limits.maxActivePerProject - active.length);
  const started: string[] = [];
  const waiting: string[] = [];
  let held = false;
  for (const t of todo) {
    if (held || free <= 0) {
      waiting.push(t.id);
      continue;
    }
    const out = await submit(data, t.work, `scene-music-${t.id}-${randomUUID()}`);
    if (out.ok) {
      started.push(t.id);
      free--;
    } else if (out.later) {
      held = true;
      waiting.push(t.id);
    } else skipped.push({ id: t.id, why: out.why });
  }
  // a scene that asked for its own music plays it once made (not another scene's, not silence)
  if (started.length) {
    const repo = await getRepo();
    for (const id of started) {
      const scene = data.scenes.find((s) => s.id === id)!;
      if (scene.musicAttemptId || scene.musicSilent)
        await repo.upsert(
          data.project.id,
          "scenes",
          sceneSchema.parse({ ...scene, musicAttemptId: null, musicSilent: false }),
        );
    }
    refresh(slug);
  }
  const s = (k: number) => (k === 1 ? "" : "s");
  const why = skipped.length
    ? ` Not made: ${[...new Set(skipped.map((x) => x.why))].slice(0, 2).join("; ")} (${skipped.length} scene${s(skipped.length)}).`
    : "";
  return {
    ok: true,
    started,
    waiting,
    skipped,
    message:
      started.length === 0
        ? waiting.length
          ? "Every slot is busy: the music starts on its own as slots free up."
          : why.trim() || "Nothing to make."
        : `Composing music for ${started.length} scene${s(started.length)}.${waiting.length ? ` ${waiting.length} more wait for a free slot.` : ""}${why}`,
  };
}

/**
 * A scene's music: `own` (its own newest), `none` (silence), or a music attempt of the project ("same music as
 * scene N"). Free; the edit picks it up with "Use current music".
 */
async function chooseMusic_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const scene = data.scenes.find((s) => s.id === str(form, "sceneId"));
  if (!scene) throw new UserFacingError("That scene no longer exists.");
  const choice = str(form, "choice");
  let next = scene;
  if (choice === "none") next = { ...scene, musicAttemptId: null, musicSilent: true };
  else if (choice === "own") next = { ...scene, musicAttemptId: null, musicSilent: false };
  else {
    let views;
    try {
      views = (await musicAttempts(data.project.id)).views;
    } catch (err) {
      if (missing(err)) throw new UserFacingError(NEEDS_0075);
      throw err;
    }
    const v = views.find((x) => x.attempt.id === choice && x.attempt.status === "succeeded");
    if (!v) throw new UserFacingError("That music is not finished, or no longer exists.");
    next = { ...scene, musicAttemptId: v.attempt.id, musicSilent: false };
  }
  try {
    await (await getRepo()).upsert(data.project.id, "scenes", sceneSchema.parse(next));
  } catch (err) {
    if (missing(err)) throw new UserFacingError(NEEDS_0075);
    throw err;
  }
  refresh(slug);
  return {
    ok: true,
    message:
      choice === "none" ? "This scene has no music." : "Music chosen. Put it under the scene in the edit.",
  };
}

export async function quoteMusic(form: FormData): Promise<MusicQuote | ActionResult> {
  return runAction(() => quoteMusic_impl(form), { name: "quoteMusic" });
}

export async function makeMusic(form: FormData): Promise<MakeMusicResult | ActionResult> {
  return runAction(() => makeMusic_impl(form), { name: "makeMusic" });
}

export async function chooseMusic(form: FormData): Promise<ActionResult> {
  return runAction(() => chooseMusic_impl(form), { name: "chooseMusic" });
}
