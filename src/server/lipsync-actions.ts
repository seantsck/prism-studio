"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { GenerationSubmitError } from "@/data/generation-repository";
import { userPrice } from "@/domain/pricing/user-price";
import { prepareLipSync } from "@/generation/lipsync-submission";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { clipTries } from "./episode-clips";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";
import { lipSyncState } from "./lipsync";
import { requireProjectFresh } from "./repo";

/**
 * LIP SYNC ON THE CLIP (docs/lip-sync-dub.md): one confirmed price for the shots ticked, then each Shot's current clip
 * goes to Sync Labs to have its mouths redrawn to its recorded lines. A finished one becomes the Shot's clip (see
 * autoUseShotClips); the clip it was made from is kept. Shots beyond the free slots wait on the server.
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();

async function lipSyncShots_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const user = await requireUser();
  const generation = await getGenerationRepo();
  // the revision BEFORE the project is read: a package input changed in between refuses the try
  const revision = (await generation.projectRevision(slug))?.revision ?? null;
  const data = await requireProjectFresh(slug);
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  const state = lipSyncState(data, episode);
  if (!state.available.ok) throw new UserFacingError(state.available.reason);
  const ticked = new Set(form.getAll("shotId").map(String));
  const todo = state.shots.filter((s) => ticked.has(s.id) && !s.done && !s.making);
  if (todo.length === 0) throw new UserFacingError("Tick the shots whose mouths should be fixed.");
  const total = todo.reduce((t, s) => t + s.usd, 0);
  const raw = str(form, "confirmedTotalUsd");
  const confirmed = Number(raw);
  if (!raw || !Number.isFinite(confirmed) || confirmed + 1e-9 < total)
    throw new UserFacingError(
      `The price is now $${(userPrice(total) ?? 0).toFixed(2)}. Reload the page to see it, then confirm again. Nothing was started.`,
    );
  const started: string[] = [];
  const skipped: string[] = [];
  for (const s of todo) {
    const source = clipTries(data, s.id).find((a) => a.approved)!;
    const prepared = prepareLipSync({
      data,
      shotId: s.id,
      source,
      registry: getRegistry(),
      config: getGenerationConfig(),
      userId: user.kind === "supabase" ? user.id : null,
      idempotencyKey: `lipsync-${source.id}-${randomUUID()}`,
      expectedProjectRevision: revision,
    });
    if (!prepared.ok) {
      skipped.push(`${s.code}: ${prepared.reasons[0]}`);
      continue;
    }
    try {
      await generation.createAttemptWithJob({ ...prepared.input, waitForSlot: true });
      started.push(s.code);
    } catch (err) {
      if (err instanceof GenerationSubmitError || (err as { name?: string }).name === "GenerationSubmitError")
        skipped.push(`${s.code}: ${(err as Error).message}`);
      else throw err;
    }
  }
  revalidatePath(`/projects/${slug}`, "layout");
  if (!started.length) throw new UserFacingError(skipped.slice(0, 3).join(" · ") || "Nothing was started.");
  return {
    ok: true,
    message: `Fixing the mouths on ${started.length} shot${started.length === 1 ? "" : "s"} (${started.join(", ")}). Each becomes the shot's clip when it's done; the old clip is kept.${skipped.length ? ` Not started: ${skipped.slice(0, 2).join(" · ")}.` : ""}`,
  };
}

export async function lipSyncShots(form: FormData): Promise<ActionResult> {
  return runAction(() => lipSyncShots_impl(form), { name: "lipSyncShots" });
}
