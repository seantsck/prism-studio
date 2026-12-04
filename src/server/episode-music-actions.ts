"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { GenerationSubmitError } from "@/data/generation-repository";
import { MUSIC_DESCRIPTION_MAX, musicDescriptionFor, scenesLengthFor } from "@/domain/music";
import { userPrice } from "@/domain/pricing/user-price";
import { episodeSchema, sceneSchema, type ProjectData } from "@/domain/schemas";
import { prepareMusic, type MusicWork } from "@/generation/music-submission";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { isMusicPlanRequest } from "@/domain/music-plan";
import { coversOf, musicAttempts, musicPlanScenes } from "./episode-music";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";
import { getRepo, requireProjectFresh } from "./repo";
import { recordRun } from "./run-notifications";
import { quoteMusicPlan } from "./series-start";
import { getWritingRepo } from "./story";
import { sendSubjectBatch } from "./subject-batch";
import { askPrism } from "./writing-actions";

/**
 * MUSIC FOR EACH SCENE (docs/music.md): one quoted price for the scenes asked for, one confirmation, then each scene's
 * music on the existing queue at the price confirmed; and the scene's choice (its own, another scene's, or none), free.
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const refresh = (slug: string) => revalidatePath(`/projects/${slug}`, "layout");
const NEEDS_0075 = "Music needs a one-time database update (migration 0075) that has not been applied yet.";
const NEEDS_0076 =
  "The episode's music style needs a one-time database update (migration 0076) that has not been applied yet.";
const MUSIC_STYLE_MAX = 300;
/** a submission that only has to wait (every slot taken, too many at once): it goes on the waiting list */
const LATER = new Set(["project_busy", "throttled"]);

export interface MusicQuote {
  ok: true;
  /** each piece: the scene it starts at, and the later scenes it is also made for */
  scenes: Array<{ id: string; usd: number; ms: number; covers: string[] }>;
  skipped: Array<{ id: string; why: string }>;
}

export interface MakeMusicResult {
  ok: true;
  started: string[];
  waiting: string[];
  skipped: Array<{ id: string; why: string }>;
  /** recorded to be told about when it is done (email / push) */
  told: boolean;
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

/** How far each piece reaches: the scene it runs to, by the scene it starts at (a JSON object in the form). */
function throughOf(form: FormData): Record<string, string> {
  try {
    const raw = JSON.parse(str(form, "through") || "{}") as unknown;
    if (!raw || typeof raw !== "object") return {};
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>).filter(([, v]) => typeof v === "string" && v),
    ) as Record<string, string>;
  } catch {
    return {};
  }
}

/** What would be made: each scene asked for (always named: music is made only where the creator asks for it). */
async function planOf(form: FormData, data: ProjectData) {
  const episodeId = str(form, "episodeId");
  if (!data.episodes.some((e) => e.id === episodeId))
    throw new UserFacingError("Choose one of this project's Episodes.");
  const asked = str(form, "sceneIds").split(",").filter(Boolean);
  if (asked.length === 0) throw new UserFacingError("Choose which scenes get music.");
  const texts = textsOf(form);
  const through = throughOf(form);
  const episode = data.episodes.find((e) => e.id === episodeId)!;
  const inOrder = data.scenes
    .filter((s) => s.episodeId === episodeId && data.shots.some((x) => x.sceneId === s.id))
    .sort((a, b) => a.order - b.order);
  let views: Awaited<ReturnType<typeof musicAttempts>>["views"];
  let by: Awaited<ReturnType<typeof musicAttempts>>["by"];
  try {
    ({ views, by } = await musicAttempts(data.project.id));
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
    const mine = by.get(id) ?? [];
    if (mine.some((v) => v.attempt.status === "queued" || v.attempt.status === "running")) continue;
    // the run: from this scene to the one asked for (a later scene of the episode), else this scene alone
    const from = inOrder.findIndex((s) => s.id === id);
    const to = through[id] ? inOrder.findIndex((s) => s.id === through[id]) : from;
    if (from >= 0 && to >= 0 && to < from) {
      skipped.push({ id, why: "a piece runs forward, to a later scene" });
      continue;
    }
    const run = from >= 0 && to > from ? inOrder.slice(from, to + 1).map((s) => s.id) : [id];
    const length = scenesLengthFor(data, run);
    if (run.length > 1 && length.cut) {
      skipped.push({ id, why: "those scenes are longer than 5 minutes together: choose fewer" });
      continue;
    }
    // a piece being made for any scene of the run: not twice
    if (
      views.some(
        (v) =>
          (v.attempt.status === "queued" || v.attempt.status === "running") &&
          run.some((r) => v.attempt.musicSceneId === r || coversOf(v).includes(r)),
      )
    )
      continue;
    const newest = mine[0];
    const said = newest
      ? String(
          (newest.attempt.packageSnapshot as Record<string, unknown>)?.text ?? newest.attempt.prompt ?? "",
        )
      : "";
    const text = texts[id] || said.trim() || musicDescriptionFor(scene, data);
    const work: MusicWork = {
      sceneId: id,
      text,
      durationMs: length.ms,
      style: episode.musicStyle ?? "",
      coverSceneIds: run.slice(1),
    };
    const priced = prepareMusic({ data, work, registry, userId: null, idempotencyKey: "price-only", config });
    if (!priced.ok) skipped.push({ id, why: priced.reasons[0] ?? "it cannot be made" });
    else todo.push({ id, work, usd: priced.estimate.amount ?? 0 });
  }
  return { todo, skipped };
}

async function quoteMusic_impl(form: FormData): Promise<MusicQuote | ActionResult> {
  const data = await requireProjectFresh(str(form, "projectSlug"));
  const { todo, skipped } = await planOf(form, data);
  return {
    ok: true,
    scenes: todo.map((t) => ({
      id: t.id,
      usd: t.usd,
      ms: t.work.durationMs,
      covers: t.work.coverSceneIds ?? [],
    })),
    skipped,
  };
}

async function submit(data: ProjectData, work: MusicWork, key: string, waitForSlot = false) {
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
    const created = await (
      await getGenerationRepo()
    ).createSubjectImageAttempt({ ...prepared.input, ...(waitForSlot ? { waitForSlot } : {}) });
    return { ok: true as const, attemptId: created.attempt.id };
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
  // the free slots start now; the rest wait on the server and start on their own (subject-batch.ts)
  const batch = await sendSubjectBatch(data.project.id, todo, (t, waitForSlot) =>
    submit(data, t.work, `scene-music-${t.id}-${randomUUID()}`, waitForSlot),
  );
  const { started, waiting } = batch;
  skipped.push(...batch.skipped);
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  const told =
    batch.tries.length > 0 &&
    (await recordRun({
      kind: "music",
      projectId: data.project.id,
      title: `${episode?.title || "Episode"}: music`,
      path: `/projects/${slug}/sound?ep=${episode?.slug ?? ""}`,
      attemptIds: batch.tries,
    }));
  // every scene a new piece is made for (now or from the waiting list) plays it once made (not another scene's, not
  // silence)
  if (started.length || waiting.length) {
    const repo = await getRepo();
    const runOf = new Map(todo.map((t) => [t.id, [t.id, ...(t.work.coverSceneIds ?? [])]]));
    for (const id of [...started, ...waiting].flatMap((x) => runOf.get(x) ?? [x])) {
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
    told,
    message:
      started.length === 0
        ? waiting.length
          ? `Every slot is busy: the music for ${waiting.length} scene${waiting.length === 1 ? "" : "s"} waits on the server and starts on its own as slots free up.`
          : why.trim() || "Nothing to make."
        : `Composing music for ${started.length} scene${s(started.length)}.${waiting.length ? ` ${waiting.length} more wait${waiting.length === 1 ? "s" : ""} on the server for a free slot (the page can be closed).` : ""}${why}`,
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

/** The episode's music style: one line sent with every piece composed for it from now on (free). */
async function setMusicStyle_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  const style = str(form, "style").replace(/\s+/g, " ").slice(0, MUSIC_STYLE_MAX);
  try {
    await (
      await getRepo()
    ).upsert(data.project.id, "episodes", episodeSchema.parse({ ...episode, musicStyle: style }));
  } catch (err) {
    if (missing(err)) throw new UserFacingError(NEEDS_0076);
    throw err;
  }
  refresh(slug);
  return {
    ok: true,
    message: style
      ? "Style saved. Every piece you compose from now on uses it (pieces already made stay as they are)."
      : "Style cleared.",
  };
}

/**
 * PRISM'S SUGGESTION (src/domain/music-plan.ts): Prism reads the episode and proposes its whole score (a style, and
 * for each scene a new piece, the piece before carrying on, or none). Writing it costs a few cents with a paid writer
 * (confirmed first); nothing is composed until the creator presses Compose on the suggestion.
 */
async function suggestMusic_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  const q = quoteMusicPlan(episode, musicPlanScenes(data, episode), data, str(form, "model") || null);
  if (!q.ok) throw new UserFacingError(q.reason);
  if (q.paid) {
    const c = Number(str(form, "confirmedTotalUsd"));
    if (!str(form, "confirmedTotalUsd") || !Number.isFinite(c) || c + 1e-9 < q.usd)
      throw new UserFacingError("The price changed. Reload the page to see it, then try again.");
  }
  const f = new FormData();
  const fields: Record<string, string> = {
    projectSlug: slug,
    episodeId: episode.id,
    preset: "brainstorm",
    scopeKind: "episode",
    instruction: q.instruction!,
    model: q.model,
    noRedirect: "1",
    ...(q.paid ? { confirmedTotalUsd: q.usd.toFixed(4) } : {}),
  };
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  const r = await askPrism(f);
  if (!r.ok) throw new UserFacingError(r.error);
  refresh(slug);
  return { ok: true, message: "Prism is listening to the episode…" };
}

/** Put a suggestion away (discarded, or used: its pieces were sent to be composed). Free. */
async function closeMusicSuggestion_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  const data = await requireProjectFresh(str(form, "projectSlug"));
  const writing = await getWritingRepo();
  const p = await writing.getProposal(data.project.id, str(form, "proposalId"));
  if (!p || !isMusicPlanRequest(p.instruction))
    throw new UserFacingError("That suggestion is not here any more.");
  await writing.rejectProposal(data.project.id, p.id, new Date().toISOString());
  refresh(data.project.slug);
  return { ok: true, message: "Suggestion put away." };
}

export async function suggestMusic(form: FormData): Promise<ActionResult> {
  return runAction(() => suggestMusic_impl(form), { name: "suggestMusic" });
}

export async function closeMusicSuggestion(form: FormData): Promise<ActionResult> {
  return runAction(() => closeMusicSuggestion_impl(form), { name: "closeMusicSuggestion" });
}

export async function setMusicStyle(form: FormData): Promise<ActionResult> {
  return runAction(() => setMusicStyle_impl(form), { name: "setMusicStyle" });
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
