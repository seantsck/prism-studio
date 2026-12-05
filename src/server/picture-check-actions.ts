"use server";

import { revalidatePath } from "next/cache";
import { userPrice } from "@/domain/pricing/user-price";
import type { Episode, ProjectData } from "@/domain/schemas";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { episodeChecks, getPictureChecks, planChecks, runMemoryChecks } from "./picture-checks";
import { requireProjectFresh } from "./repo";

/**
 * PICTURE CHECKS (docs/picture-checks.md), the write side.
 *
 *   quotePictureChecks    how many pictures would be checked and the most it can cost (nothing is started)
 *   checkPictures         asks for them, at the price the creator confirmed; the worker runs them
 *   stopPictureChecks     stops the checks not started yet (never charged)
 *   setPictureChecksAuto  check every new Shot picture of the project on its own (the price per picture shown first)
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const MAX_AT_ONCE = 300;

async function load(form: FormData): Promise<{ data: ProjectData; episode: Episode }> {
  const data = await requireProjectFresh(str(form, "projectSlug"));
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  return { data, episode };
}

/** The Shots to check: a scene's (or every scene's) pictures not checked yet; with `again`, every picture. */
async function wanted(data: ProjectData, episode: Episode, form: FormData): Promise<string[]> {
  const sceneId = str(form, "sceneId");
  const again = str(form, "again") === "1";
  const checks = await episodeChecks(data, episode);
  if (checks.unavailable)
    throw new UserFacingError(
      "Picture checks need a one-time database update (migration 0081) that has not been applied yet.",
    );
  const inScene = new Set(
    data.shots
      .filter((s) => s.episodeId === episode.id && (!sceneId || s.sceneId === sceneId))
      .map((s) => s.id),
  );
  const busy = new Set(
    [...checks.byShot].filter(([, c]) => c.status === "queued" || c.status === "running").map(([id]) => id),
  );
  const pool = again
    ? [...checks.byShot.keys(), ...checks.unchecked]
    : [...checks.unchecked, ...checks.failed];
  return pool.filter((id) => inScene.has(id) && !busy.has(id)).slice(0, MAX_AT_ONCE);
}

export type CheckQuote = { ok: true; count: number; priceUsd: number } | Exclude<ActionResult, { ok: true }>;

async function quote_impl(form: FormData): Promise<CheckQuote> {
  const user = await requireUser();
  const { data, episode } = await load(form);
  const plans = planChecks(data, episode, await wanted(data, episode, form), user.id);
  const cost = plans.reduce((n, p) => n + p.estimateUsd, 0);
  return { ok: true, count: plans.length, priceUsd: userPrice(cost) ?? 0 };
}

async function check_impl(form: FormData): Promise<ActionResult> {
  const user = await requireUser();
  const { data, episode } = await load(form);
  const plans = planChecks(data, episode, await wanted(data, episode, form), user.id);
  if (!plans.length) return { ok: true, message: "Every picture here is checked already." };
  const price = userPrice(plans.reduce((n, p) => n + p.estimateUsd, 0)) ?? 0;
  const confirmed = Number(str(form, "confirmedPriceUsd"));
  if (!Number.isFinite(confirmed) || confirmed + 1e-9 < price)
    throw new UserFacingError(
      `The price is now up to $${price.toFixed(2)}. Confirm again to check these pictures. Nothing was started.`,
    );
  const n = await (await getPictureChecks()).request(plans);
  await runMemoryChecks();
  revalidatePath(`/projects/${data.project.slug}`, "layout");
  return {
    ok: true,
    message: `Checking ${n} picture${n === 1 ? "" : "s"}. Results appear here as they come in (the page can be closed).`,
  };
}

async function stop_impl(form: FormData): Promise<ActionResult> {
  const { data } = await load(form);
  const n = await (await getPictureChecks()).stopQueued(data.project.id);
  revalidatePath(`/projects/${data.project.slug}`, "layout");
  return {
    ok: true,
    message: n ? `Stopped ${n} check${n === 1 ? "" : "s"} not started yet.` : "Nothing was waiting.",
  };
}

async function auto_impl(form: FormData): Promise<ActionResult> {
  const user = await requireUser();
  const { data } = await load(form);
  const on = str(form, "auto") === "1";
  try {
    await (await getPictureChecks()).setAuto(data.project.id, user.id, on);
  } catch (e) {
    if ((e as { code?: string })?.code === "42P01")
      throw new UserFacingError(
        "Picture checks need a one-time database update (migration 0081) that has not been applied yet.",
      );
    throw e;
  }
  revalidatePath(`/projects/${data.project.slug}`, "layout");
  return {
    ok: true,
    message: on
      ? "Every new picture of a shot is now checked on its own."
      : "New pictures are no longer checked on their own.",
  };
}

export async function quotePictureChecks(form: FormData): Promise<CheckQuote> {
  return (await runAction(() => quote_impl(form), { name: "quotePictureChecks" })) as CheckQuote;
}
export async function checkPictures(form: FormData): Promise<ActionResult> {
  return runAction(() => check_impl(form), { name: "checkPictures" });
}
export async function stopPictureChecks(form: FormData): Promise<ActionResult> {
  return runAction(() => stop_impl(form), { name: "stopPictureChecks" });
}
export async function setPictureChecksAuto(form: FormData): Promise<ActionResult> {
  return runAction(() => auto_impl(form), { name: "setPictureChecksAuto" });
}
