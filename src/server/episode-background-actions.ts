"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { GenerationSubmitError } from "@/data/generation-repository";
import { sceneLengthFor } from "@/domain/music";
import { userPrice } from "@/domain/pricing/user-price";
import type { ProjectData } from "@/domain/schemas";
import { SOUND_DESCRIPTION_MAX, backgroundDescriptionFor, backgroundLengthFor } from "@/domain/sound";
import { prepareBackground, type BackgroundWork } from "@/generation/background-submission";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { backgroundInFlight, backgroundsByScene } from "./episode-background";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";
import { requireProjectFresh } from "./repo";

/**
 * A BACKGROUND FOR EACH SCENE (docs/sound.md): one quoted price for the scenes asked for, one confirmation, then each
 * scene's looping background on the existing queue at the price confirmed.
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const NEEDS_0076 =
  "Scene backgrounds need a one-time database update (migration 0076) that has not been applied yet.";
const LATER = new Set(["project_busy", "throttled"]);
const missing = (err: unknown) => (err as { code?: string }).code === "42703";

export interface BackgroundsQuote {
  ok: true;
  scenes: Array<{ id: string; usd: number; ms: number }>;
  skipped: Array<{ id: string; why: string }>;
}

export interface MakeBackgroundsResult {
  ok: true;
  started: string[];
  waiting: string[];
  skipped: Array<{ id: string; why: string }>;
  message: string;
}

function textsOf(form: FormData): Record<string, string> {
  try {
    const raw = JSON.parse(str(form, "texts") || "{}") as unknown;
    if (!raw || typeof raw !== "object") return {};
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>)
        .filter(([, v]) => typeof v === "string" && v.trim())
        .map(([k, v]) => [k, (v as string).trim().slice(0, SOUND_DESCRIPTION_MAX)]),
    );
  } catch {
    return {};
  }
}

async function planOf(form: FormData, data: ProjectData) {
  const episodeId = str(form, "episodeId");
  if (!data.episodes.some((e) => e.id === episodeId))
    throw new UserFacingError("Choose one of this project's Episodes.");
  const asked = str(form, "sceneIds").split(",").filter(Boolean);
  if (asked.length === 0) throw new UserFacingError("Choose which scenes get a background.");
  const texts = textsOf(form);
  let by: Awaited<ReturnType<typeof backgroundsByScene>>;
  try {
    by = await backgroundsByScene(data.project.id);
  } catch (err) {
    if (missing(err)) throw new UserFacingError(NEEDS_0076);
    throw err;
  }
  const registry = getRegistry();
  const config = getGenerationConfig();
  const todo: Array<{ id: string; work: BackgroundWork; usd: number }> = [];
  const skipped: Array<{ id: string; why: string }> = [];
  for (const id of asked) {
    const scene = data.scenes.find((s) => s.id === id && s.episodeId === episodeId);
    if (!scene) {
      skipped.push({ id, why: "that scene is not in this episode" });
      continue;
    }
    const views = by.get(id) ?? [];
    if (views.some(backgroundInFlight)) continue;
    const text =
      texts[id] || (views[0]?.attempt.prompt ?? "").trim() || backgroundDescriptionFor(data, scene);
    const work: BackgroundWork = {
      sceneId: id,
      text,
      durationMs: backgroundLengthFor(sceneLengthFor(data, id).ms),
    };
    const priced = prepareBackground({
      data,
      work,
      registry,
      userId: null,
      idempotencyKey: "price-only",
      config,
    });
    if (!priced.ok) skipped.push({ id, why: priced.reasons[0] ?? "it cannot be made" });
    else todo.push({ id, work, usd: priced.estimate.amount ?? 0 });
  }
  return { todo, skipped };
}

async function quoteBackgrounds_impl(form: FormData): Promise<BackgroundsQuote | ActionResult> {
  const data = await requireProjectFresh(str(form, "projectSlug"));
  const { todo, skipped } = await planOf(form, data);
  return { ok: true, scenes: todo.map((t) => ({ id: t.id, usd: t.usd, ms: t.work.durationMs })), skipped };
}

async function submit(data: ProjectData, work: BackgroundWork, key: string) {
  const user = await requireUser();
  const prepared = prepareBackground({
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
    if (pg === "42703" || pg === "23514") throw new UserFacingError(NEEDS_0076);
    throw err;
  }
}

async function makeBackgrounds_impl(form: FormData): Promise<MakeBackgroundsResult | ActionResult> {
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
    const out = await submit(data, t.work, `scene-background-${t.id}-${randomUUID()}`);
    if (out.ok) {
      started.push(t.id);
      free--;
    } else if (out.later) {
      held = true;
      waiting.push(t.id);
    } else skipped.push({ id: t.id, why: out.why });
  }
  if (started.length) revalidatePath(`/projects/${slug}`, "layout");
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
          ? "Every slot is busy right now: try again in a minute. Nothing was started for these."
          : why.trim() || "Nothing to make."
        : `Making the background of ${started.length} scene${s(started.length)}.${waiting.length ? ` ${waiting.length} more did not start (every slot is busy): make them again in a minute.` : ""}${why}`,
  };
}

export async function quoteBackgrounds(form: FormData): Promise<BackgroundsQuote | ActionResult> {
  return runAction(() => quoteBackgrounds_impl(form), { name: "quoteBackgrounds" });
}

export async function makeBackgrounds(form: FormData): Promise<MakeBackgroundsResult | ActionResult> {
  return runAction(() => makeBackgrounds_impl(form), { name: "makeBackgrounds" });
}
