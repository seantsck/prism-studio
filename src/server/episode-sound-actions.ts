"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { GenerationSubmitError } from "@/data/generation-repository";
import { userPrice } from "@/domain/pricing/user-price";
import type { ProjectData } from "@/domain/schemas";
import { clipOfShot, SOUND_DESCRIPTION_MAX, soundDescriptionFor, soundLengthFor } from "@/domain/sound";
import { prepareSound, type SoundWork } from "@/generation/sound-submission";
import { RUNWAY_CLIP_SOUND } from "@/generation/providers/runway/clip-sound";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { currentSound, episodeSoundShots, soundsByShot } from "./episode-sounds";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";
import { requireProjectFresh } from "./repo";
import { recordRun } from "./run-notifications";
import { sendSubjectBatch } from "./subject-batch";

/**
 * SOUND FOR EVERY SHOT (docs/sound.md): one quoted price for the filmed shots asked for, one confirmation, then each
 * Shot's sound on the existing queue at the price confirmed, as many as the project has free slots now (the rest wait
 * on the server and start on their own; docs/film-waiting-list.md).
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const refresh = (slug: string) => revalidatePath(`/projects/${slug}`, "layout");
const NEEDS_0074 = "Sound needs a one-time database update (migration 0074) that has not been applied yet.";
/** a submission that only has to wait (every slot taken, too many at once): it goes on the waiting list */
const LATER = new Set(["project_busy", "throttled"]);

export interface SoundsQuote {
  ok: true;
  shots: Array<{ id: string; usd: number; ms: number }>;
  skipped: Array<{ id: string; why: string }>;
  /** shots with no clip yet (their sound waits for it) */
  notFilmed: number;
}

export interface MakeSoundsResult {
  ok: true;
  started: string[];
  waiting: string[];
  skipped: Array<{ id: string; why: string }>;
  /** recorded to be told about when it is done (email / push) */
  told: boolean;
  message: string;
}

/** The words the creator edited, by Shot (a JSON object in the form), else nothing. */
function textsOf(form: FormData): Record<string, string> {
  try {
    const raw = JSON.parse(str(form, "texts") || "{}") as unknown;
    if (!raw || typeof raw !== "object") return {};
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>)
        .filter(([, v]) => typeof v === "string")
        .map(([k, v]) => [k, (v as string).trim().slice(0, SOUND_DESCRIPTION_MAX)]),
    );
  } catch {
    return {};
  }
}

/** What would be made for the form: each Shot asked for with its words, length and price, or why not. */
async function planOf(form: FormData, data: ProjectData) {
  const episodeId = str(form, "episodeId");
  if (!data.episodes.some((e) => e.id === episodeId))
    throw new UserFacingError("Choose one of this project's Episodes.");
  const sceneId = str(form, "sceneId");
  const asked = new Set(str(form, "shotIds").split(",").filter(Boolean));
  // `again`: the shots named are made again even when they have a sound that fits (Redo)
  const again = str(form, "again") === "1";
  const texts = textsOf(form);
  // "clip": made from each Shot's clip (Runway video-to-audio, docs/clip-sound.md); else from the words (ElevenLabs)
  const fromClip = str(form, "engine") === "clip";
  let by: Awaited<ReturnType<typeof soundsByShot>>;
  try {
    by = await soundsByShot(data.project.id);
  } catch (err) {
    if ((err as { code?: string }).code === "42703") throw new UserFacingError(NEEDS_0074);
    throw err;
  }
  const registry = getRegistry();
  const config = getGenerationConfig();
  const todo: Array<{ id: string; work: SoundWork; usd: number }> = [];
  const skipped: Array<{ id: string; why: string }> = [];
  let notFilmed = 0;
  for (const shot of episodeSoundShots(data, episodeId)) {
    if (sceneId && shot.sceneId !== sceneId) continue;
    if (asked.size && !asked.has(shot.id)) continue;
    const views = by.get(shot.id) ?? [];
    if (views.some((v) => v.attempt.status === "queued" || v.attempt.status === "running")) continue;
    const clip = clipOfShot(data, shot.id);
    const length = soundLengthFor(clip?.durationMs ?? null);
    if (!length) {
      notFilmed++;
      continue;
    }
    const current = currentSound(views);
    const made = current
      ? ((current.view.attempt.request?.durationMs as number | null | undefined) ?? null)
      : null;
    // a sound that fits is kept, unless it was made the other way (words vs the clip) than asked for now
    const madeFromClip = current?.view.attempt.model === RUNWAY_CLIP_SOUND;
    if (!again && made != null && Math.abs(made - length.ms) <= 100 && madeFromClip === fromClip) continue;
    const text = texts[shot.id] || (views[0]?.attempt.prompt ?? "").trim() || soundDescriptionFor(data, shot);
    const clipAsset = clip ? data.attempts.find((a) => a.id === clip.attemptId)?.outputAssetId : null;
    if (fromClip && !clipAsset) {
      skipped.push({ id: shot.id, why: "its clip's file is missing" });
      continue;
    }
    const work: SoundWork = {
      shotId: shot.id,
      text,
      durationMs: length.ms,
      ...(fromClip && clipAsset ? { fromClip: { assetId: clipAsset } } : {}),
    };
    const priced = prepareSound({ data, work, registry, userId: null, idempotencyKey: "price-only", config });
    if (!priced.ok) skipped.push({ id: shot.id, why: priced.reasons[0] ?? "it cannot be made" });
    else todo.push({ id: shot.id, work, usd: priced.estimate.amount ?? 0 });
  }
  return { todo, skipped, notFilmed };
}

async function quoteSounds_impl(form: FormData): Promise<SoundsQuote | ActionResult> {
  const data = await requireProjectFresh(str(form, "projectSlug"));
  const { todo, skipped, notFilmed } = await planOf(form, data);
  return {
    ok: true,
    shots: todo.map((t) => ({ id: t.id, usd: t.usd, ms: t.work.durationMs })),
    skipped,
    notFilmed,
  };
}

async function submit(data: ProjectData, work: SoundWork, key: string, waitForSlot = false) {
  const user = await requireUser();
  const prepared = prepareSound({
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
    // a database without migration 0074: no sound column, or audio refused for it
    const pg = (err as { code?: string }).code;
    if (pg === "42703" || pg === "23514") throw new UserFacingError(NEEDS_0074);
    throw err;
  }
}

async function makeSounds_impl(form: FormData): Promise<MakeSoundsResult | ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const { todo, skipped } = await planOf(form, data);
  // never more than the creator confirmed (a resend of what waits carries the total confirmed for it)
  const total = todo.reduce((s, t) => s + t.usd, 0);
  const raw = str(form, "confirmedTotalUsd");
  const n = Number(raw);
  if (total > 0 && (!raw || !Number.isFinite(n) || n + 1e-9 < total))
    throw new UserFacingError(
      `The price is now $${(userPrice(total) ?? 0).toFixed(2)}. Reload the page to see it, then confirm again. Nothing was started.`,
    );

  // the free slots start now; the rest wait on the server and start on their own (subject-batch.ts)
  const batch = await sendSubjectBatch(data.project.id, todo, (t, waitForSlot) =>
    submit(data, t.work, `shot-sound-${t.id}-${randomUUID()}`, waitForSlot),
  );
  const { started, waiting } = batch;
  skipped.push(...batch.skipped);
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  const told =
    batch.tries.length > 0 &&
    (await recordRun({
      kind: "sound",
      projectId: data.project.id,
      title: `${episode?.title || "Episode"}: sounds`,
      path: `/projects/${slug}/sound?ep=${episode?.slug ?? ""}`,
      attemptIds: batch.tries,
    }));
  if (started.length || waiting.length) refresh(slug);
  const s = (k: number) => (k === 1 ? "" : "s");
  const why = skipped.length
    ? ` Not made: ${[...new Set(skipped.map((x) => x.why))].slice(0, 2).join("; ")} (${skipped.length} shot${s(skipped.length)}).`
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
          ? `Every slot is busy: ${waiting.length} sound${waiting.length === 1 ? "" : "s"} wait${waiting.length === 1 ? "s" : ""} on the server and start on their own as slots free up.`
          : why.trim() || "Nothing to make."
        : `Making ${started.length} sound${s(started.length)}.${waiting.length ? ` ${waiting.length} more wait${waiting.length === 1 ? "s" : ""} on the server for a free slot (the page can be closed).` : ""}${why}`,
  };
}

export async function quoteSounds(form: FormData): Promise<SoundsQuote | ActionResult> {
  return runAction(() => quoteSounds_impl(form), { name: "quoteSounds" });
}

export async function makeSounds(form: FormData): Promise<MakeSoundsResult | ActionResult> {
  return runAction(() => makeSounds_impl(form), { name: "makeSounds" });
}
