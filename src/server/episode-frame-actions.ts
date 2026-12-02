"use server";

import { revalidatePath } from "next/cache";
import { CandidateError } from "@/data/candidates-repository";
import { isOffered } from "@/domain/generation/models/offered";
import { userPrice } from "@/domain/pricing/user-price";
import { planStandInSwap } from "@/domain/shot-stand-in";
import {
  episodeShots,
  framedShotIds,
  pictureBlockers,
  planEpisodeReady,
  readyPlanIsEmpty,
  readyPlanOfScene,
} from "@/domain/shot-ready";
import {
  CandidateSetBlockedError,
  planCandidateSet,
  submitCandidateSet,
  type CandidateSetPlan,
} from "@/generation/candidate-set";
import type { Shot } from "@/domain/schemas";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { getCandidateRepo } from "./candidates";
import { EPISODE_PICTURES_PURPOSE, finishedPictures, pictureTries } from "./episode-frames";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";
import { getRepo, requireProjectFresh } from "./repo";

/**
 * Pictures for every Shot of an Episode, the write side (see src/server/episode-frames.ts):
 *
 *   readyEpisodeScene   one Scene's part of "fill in what a picture needs": free, deterministic, only empty fields,
 *                       and the Looks and Location its Shots are drawn from are locked. The page calls it Scene by
 *                       Scene, so each request is small and a stopped run leaves whole Scenes done.
 *   makeEpisodeFrames   one picture for each Shot asked for, each through the Shot page's own path (a one-model
 *                       Production Frame candidate set: same gate, same price, same worker). The total the creator
 *                       confirmed is checked against the server's own; only as many start as the project has free
 *                       slots, and the rest are reported as waiting (not started, not charged).
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const refresh = (slug: string) => revalidatePath(`/projects/${slug}`, "layout");
const now = () => new Date().toISOString();

async function readyEpisodeScene_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  await requireUser();
  const data = await requireProjectFresh(slug);
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  const scene = data.scenes.find((s) => s.id === str(form, "sceneId") && s.episodeId === episode.id);
  if (!scene) throw new UserFacingError("Choose one of this episode's scenes.");
  // the whole Episode is planned (a Shot follows the Shot before it, across Scenes); this Scene's part is written
  const plan = planEpisodeReady(data, episode.id, { outdoorWeather: str(form, "weather") });
  const part = readyPlanOfScene(data, plan, scene.id);
  if (!readyPlanIsEmpty(part)) {
    const repo = await getRepo();
    // the locks first: a Shot is only ever left "ready" with what it is drawn from already locked
    for (const look of part.looks) await repo.upsert(data.project.id, "looks", look);
    for (const location of part.locations) await repo.upsert(data.project.id, "locations", location);
    if (part.shots.length) {
      const at = now();
      await repo.upsertMany(
        data.project.id,
        "shots",
        part.shots.map((s) => ({ ...s, updatedAt: at })),
      );
    }
  }
  // the page asks for one re-read at the end of its run (and after a failure), not one per Scene
  if (str(form, "last") === "1") refresh(slug);
  return { ok: true, message: String(part.shots.length) };
}

export async function readyEpisodeScene(form: FormData): Promise<ActionResult> {
  return runAction(() => readyEpisodeScene_impl(form), { name: "readyEpisodeScene" });
}

/**
 * Someone in the Episode's Shots has no outfit (Look), so those Shots cannot be drawn: the Character chosen is put in
 * them instead, in the Look each Scene calls for, or (`takeOut`) the person is taken out of them. One request for all
 * of that person's Shots; free; planned again here from the project as it is now (src/domain/shot-stand-in.ts), so the
 * browser only names the two Characters. A locked Shot, a Shot that has its picture and a Shot whose picture is being
 * made are left as they are.
 *
 * With `shotIds` the same change is made in those Shots only, whether or not the person has an outfit there: a part
 * that looks to be on the wrong side is settled Scene by Scene. Only Shots of this Episode the person is in count.
 */
async function swapShotPerson_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  await requireUser();
  const data = await requireProjectFresh(slug);
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  const takeOut = str(form, "takeOut") === "1";
  const instead = str(form, "replacementId");
  if (!takeOut && !instead) throw new UserFacingError("Choose who is in these shots instead.");
  const making = new Set(
    episodeShots(data, episode.id)
      .filter((s) => pictureTries(data, s.id).some((a) => a.status === "queued" || a.status === "running"))
      .map((s) => s.id),
  );
  // which Shots: every one where the person has no outfit, or (a part on the wrong side) the ones the page names
  const only = str(form, "shotIds").split(",").filter(Boolean);
  const plan = planStandInSwap(data, episode.id, str(form, "characterId"), takeOut ? null : instead, {
    skip: making,
    ...(only.length ? { shotIds: new Set(only) } : {}),
  });
  if (!plan.ok) throw new UserFacingError(plan.reason);
  const repo = await getRepo();
  // the lock first, as the details step does: a Shot is only ever left with what it is drawn from already locked
  for (const look of plan.looks) await repo.upsert(data.project.id, "looks", look);
  const at = now();
  await repo.upsertMany(
    data.project.id,
    "shots",
    plan.shots.map((s) => ({ ...s, updatedAt: at })),
  );
  refresh(slug);
  return { ok: true, message: plan.message };
}

export async function swapShotPerson(form: FormData): Promise<ActionResult> {
  return runAction(() => swapShotPerson_impl(form), { name: "swapShotPerson" });
}

/** What starting Shot pictures says: which started, which wait for a free slot, and which could not be made. */
export type EpisodeFramesResult =
  | {
      ok: true;
      message: string;
      started: string[];
      /** not started and not charged: sent again once a slot is free */
      waiting: string[];
      /** not started, and not tried again: why, by Shot */
      skipped: Array<{ id: string; why: string }>;
    }
  | Exclude<ActionResult, { ok: true }>;

/** The repository's reasons that mean "not now": the same Shot is simply asked for again a little later. */
const LATER = new Set(["project_busy", "throttled", "stale_package", "stale_shot"]);

async function makeEpisodeFrames_impl(form: FormData): Promise<EpisodeFramesResult> {
  const slug = str(form, "projectSlug");
  const user = await requireUser();
  const model = str(form, "model");
  const slash = model.indexOf("/");
  const selection = { provider: model.slice(0, Math.max(0, slash)), modelId: model.slice(slash + 1) };
  const registry = getRegistry();
  const engine = slash > 0 ? registry.model(selection.provider, selection.modelId) : undefined;
  if (!engine || !isOffered(selection.provider, selection.modelId) || !engine.capabilities.image)
    throw new UserFacingError("Choose an engine for the pictures.");
  const wanted = new Set(str(form, "shotIds").split(",").filter(Boolean));
  if (wanted.size === 0) throw new UserFacingError("Choose which shots to make a picture of.");

  const generation = await getGenerationRepo();
  const candidates = await getCandidateRepo();
  // read before the project itself: a submission is refused if what a picture is made from changed in between
  const revision = await generation.projectRevision(slug);
  if (!revision) throw new UserFacingError("That project no longer exists.");
  const data = await requireProjectFresh(slug);
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  const config = getGenerationConfig();
  const outcomes = await candidates.listOutcomeRecords(data.project.id);
  const framed = framedShotIds(data);
  const assets = new Map(data.assets.map((a) => [a.id, a]));

  // a Shot that got its picture meanwhile, whose picture is being made, or that has one waiting to be chosen is done
  // with: never drawn twice. Every other one is planned exactly as its own page would plan it.
  const todo: Array<{ shot: Shot; plan: CandidateSetPlan }> = [];
  const skipped: Array<{ id: string; why: string }> = [];
  for (const shot of episodeShots(data, episode.id)) {
    if (!wanted.has(shot.id) || framed.has(shot.id)) continue;
    if (pictureTries(data, shot.id).some((a) => a.status === "queued" || a.status === "running")) continue;
    const done = finishedPictures(data, shot.id, assets);
    if (done.usable.length > 0 || done.refused?.settle) continue;
    const plan = planCandidateSet({
      data,
      shotId: shot.id,
      registry,
      config,
      selections: [selection],
      outcomes,
      purpose: "production_frame",
    });
    if (plan.allowed) todo.push({ shot, plan });
    else
      skipped.push({
        id: shot.id,
        why: `${shot.shotCode}: ${pictureBlockers(data, shot.id)[0] ?? plan.blockers[0] ?? "it cannot be drawn yet"}`,
      });
  }

  const costOf = (p: CandidateSetPlan) => (p.spend.paidCount > 0 ? (p.spend.totalUsd ?? NaN) : 0);
  if (todo.some((t) => t.plan.spend.paidCount > 0)) {
    const total = todo.reduce((s, t) => s + costOf(t.plan), 0);
    const raw = str(form, "confirmedTotalUsd");
    const confirmed = Number(raw);
    if (!Number.isFinite(total))
      throw new UserFacingError("The price of these pictures could not be worked out. Nothing was started.");
    if (!raw || !Number.isFinite(confirmed) || confirmed + 1e-9 < total) {
      // the price the page shows: each picture's own price, added up
      const price = todo.reduce((s, t) => s + (userPrice(costOf(t.plan)) ?? 0), 0);
      throw new UserFacingError(
        `The price is now $${price.toFixed(2)}. Reload the page to see it, then confirm again. Nothing was started.`,
      );
    }
  }

  const active = await generation.listActiveProjectJobs(data.project.id);
  let free = Math.max(0, config.limits.maxActivePerProject - active.length);
  const started: string[] = [];
  const waiting: string[] = [];
  let held = false;
  for (const t of todo) {
    if (held || free <= 0) {
      waiting.push(t.shot.id);
      continue;
    }
    try {
      const out = await submitCandidateSet({
        data,
        shotId: t.shot.id,
        registry,
        config,
        generation,
        candidates,
        selections: [selection],
        // what the engine cannot use of a Shot is shown on the Shot's own page and on the picture's candidate page
        acknowledgeAll: true,
        confirmedTotalUsd: t.plan.spend.paidCount > 0 ? t.plan.spend.totalUsd : null,
        title: "Picture of the shot",
        // the mark by which a finished picture is put to use on its own (see autoUseShotPictures)
        purpose: EPISODE_PICTURES_PURPOSE,
        userId: user.kind === "supabase" ? user.id : null,
        projectRevision: revision.revision,
        generationPurpose: "production_frame",
      });
      if (out.submitted > 0) {
        started.push(t.shot.id);
        free--;
        continue;
      }
      const failure = out.failed[0];
      if (failure?.code && LATER.has(failure.code)) {
        // every slot is taken after all (or something moved this second): this one and the rest wait their turn
        held = true;
        waiting.push(t.shot.id);
      } else
        skipped.push({
          id: t.shot.id,
          why: `${t.shot.shotCode}: ${failure?.error ?? "it could not be started"}`,
        });
    } catch (err) {
      if (!(err instanceof CandidateSetBlockedError) && !(err instanceof CandidateError)) throw err;
      skipped.push({ id: t.shot.id, why: `${t.shot.shotCode}: ${err.message}` });
    }
  }
  if (started.length) refresh(slug);
  const s = (n: number) => (n === 1 ? "" : "s");
  return {
    ok: true,
    started,
    waiting,
    skipped,
    message:
      started.length === 0
        ? waiting.length
          ? "Every slot is busy: the pictures start on their own as slots free up. Nothing is charged until each starts."
          : skipped.length
            ? `Not started: ${skipped
                .slice(0, 3)
                .map((x) => x.why)
                .join("; ")}.`
            : "Nothing left to make."
        : `Making ${started.length} picture${s(started.length)}.${waiting.length ? ` ${waiting.length} more wait${waiting.length === 1 ? "s" : ""} for a free slot.` : ""}${
            skipped.length
              ? ` Not started: ${skipped
                  .slice(0, 3)
                  .map((x) => x.why)
                  .join("; ")}.`
              : ""
          }`,
  };
}

export async function makeEpisodeFrames(form: FormData): Promise<EpisodeFramesResult> {
  return (await runAction(() => makeEpisodeFrames_impl(form), {
    name: "makeEpisodeFrames",
  })) as EpisodeFramesResult;
}
