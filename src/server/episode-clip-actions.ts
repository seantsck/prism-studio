"use server";

import { revalidatePath } from "next/cache";
import { buildShotContext } from "@/domain/context";
import { clipLengthFor, spokenLength, type ClipLength } from "@/domain/clip-length";
import { isAnimationAttempt } from "@/domain/generation/schemas";
import { productionFrameFreshness } from "@/domain/production-frame";
import { userPrice } from "@/domain/pricing/user-price";
import { shotSchema, type Episode, type ProjectData, type Shot } from "@/domain/schemas";
import { episodeShots } from "@/domain/shot-ready";
import {
  planCandidateSet,
  preSpendChecks,
  submitCandidateSet,
  type CandidateSelection,
  type CandidateSetPlan,
} from "@/generation/candidate-set";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { getCandidateRepo } from "./candidates";
import {
  EPISODE_CLIPS_PURPOSE,
  approvedForFilming,
  clipTries,
  linesRecorded,
  shotClipEngines,
} from "./episode-clips";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";
import { getProductionFrameRepo } from "./production-frames";
import { getRepo, requireProjectFresh } from "./repo";
import { recordRun } from "./run-notifications";
import { sendShotBatch } from "./shot-batch";

/**
 * CLIPS FOR EVERY SHOT (docs/film-every-shot.md), the write side.
 *
 *   quoteClips  which Shots would be filmed, how long each clip is and what it costs (nothing is started or changed)
 *   filmShots   at the total the creator confirmed: each Shot's length is set to its clip's length, then each clip is
 *               started through the Shot page's own path (a one-model `animate_production_frame` candidate set: its
 *               picture is the first frame; same gate, price and worker), as many as the project has free slots; the
 *               rest go on the server's waiting list (docs/film-waiting-list.md): created now, at the price confirmed,
 *               and started by the worker in order as slots free up. Not charged before each starts; Stop cancels them
 *
 * A paid clip's pre-spend checks (a reference that is not stored, a request identical to a rejected take) are shown with
 * the price and must be confirmed on their own (`preSpend`), never assumed.
 *
 *   approveForFilming  free: the creator's sign-off that the Shots about to be filmed are right (continuity, and the
 *               performance of a Shot with lines). A clip is a Shot's finished output: the generation gate requires both
 *               approvals (pictures did not), so nothing is filmed before the creator says so.
 *
 * Shots filmed: the Episode's (or one scene's) Shots with no clip, nothing being made, a current picture, every line
 * recorded (the gate requires a take for each line; a clip is also tied to its takes), approved, and a length the
 * engine makes.
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const MAX_SHOTS = 200;

function engineOf(form: FormData) {
  const value = str(form, "model");
  const engine = shotClipEngines().find((e) => e.value === value);
  if (!engine) throw new UserFacingError("Choose an engine for the clips.");
  const at = value.indexOf("/");
  return { engine, selection: { provider: value.slice(0, at), modelId: value.slice(at + 1) } };
}

interface Planned {
  todo: Array<{
    shot: Shot;
    length: ClipLength;
    plan: CandidateSetPlan;
    selection: CandidateSelection;
    /** the pre-spend checks to confirm before this clip is paid for */
    checks: string[];
  }>;
  skipped: Array<{ id: string; why: string }>;
  /** Shots left out because their lines are not all recorded (not listed one by one) */
  unrecorded: number;
  /** Shots otherwise ready but not approved for filming yet (see approveForFilming) */
  unapproved: Shot[];
}

function planClips(data: ProjectData, episode: Episode, form: FormData): Planned {
  // approving needs no engine: which Shots are ready does not depend on it
  const chosen = str(form, "model") ? engineOf(form) : null;
  const sceneId = str(form, "sceneId");
  const asked = str(form, "shotIds");
  const only = asked ? new Set(asked.split(",").filter(Boolean)) : null;
  const registry = getRegistry();
  const config = getGenerationConfig();
  const shots = episodeShots(data, episode.id).filter(
    (s) => (!sceneId || s.sceneId === sceneId) && (!only || only.has(s.id)),
  );
  if (shots.length > MAX_SHOTS) throw new UserFacingError(`Film at most ${MAX_SHOTS} shots at once.`);
  const todo: Planned["todo"] = [];
  const skipped: Planned["skipped"] = [];
  let unrecorded = 0;
  const unapproved: Shot[] = [];
  for (const shot of shots) {
    const tries = clipTries(data, shot.id);
    if (tries.some((a) => a.approved)) continue; // it has its clip
    if (shot.generation.noClip) continue; // its picture is held instead: never sent to an engine
    const why = (text: string) => skipped.push({ id: shot.id, why: `${shot.shotCode}: ${text}` });
    if (tries.some((a) => a.status === "queued" || a.status === "running")) {
      why("a clip of it is being made already.");
      continue;
    }
    const ctx = buildShotContext(data, shot.id);
    if (!ctx.selectedProductionFrame) {
      why("it has no picture yet.");
      continue;
    }
    if (productionFrameFreshness(ctx, ctx.selectedProductionFrame).status === "stale") {
      why("its picture is out of date: make it again first.");
      continue;
    }
    if (!linesRecorded(data, shot)) {
      unrecorded++;
      continue;
    }
    if (!approvedForFilming(shot)) {
      unapproved.push(shot);
      continue;
    }
    if (!chosen) continue;
    const { engine, selection } = chosen;
    const length = clipLengthFor(shot, spokenLength(shot, data.dialogueLines, data.takes), engine.caps);
    if (!length) {
      why("this engine makes no clip length.");
      continue;
    }
    // planned as it will be: the Shot at its clip's length
    const timed: ProjectData = {
      ...data,
      shots: data.shots.map((s) =>
        s.id === shot.id ? { ...s, targetDurationMs: length.ms, durationMode: "manual" as const } : s,
      ),
    };
    const plan = planCandidateSet({
      data: timed,
      shotId: shot.id,
      registry,
      config,
      selections: [selection],
      outcomes: [],
      purpose: "animate_production_frame",
    });
    if (plan.allowed)
      todo.push({ shot, length, plan, selection, checks: preSpendChecks(plan).map((c) => c.check.label) });
    else why(plan.blockers[0] ?? "it cannot be filmed right now.");
  }
  return { todo, skipped, unrecorded, unapproved };
}

const costOf = (p: CandidateSetPlan) => (p.spend.paidCount > 0 ? (p.spend.totalUsd ?? NaN) : 0);

function episodeOf(data: ProjectData, form: FormData) {
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  return episode;
}

export type ClipsQuote =
  | {
      ok: true;
      shots: Array<{
        id: string;
        usd: number;
        ms: number;
        source: ClipLength["source"];
        tooLong: boolean;
        /** pre-spend checks to confirm (paid clips only) */
        checks: string[];
      }>;
      skipped: Array<{ id: string; why: string }>;
      unrecorded: number;
      unapproved: number;
    }
  | Exclude<ActionResult, { ok: true }>;

async function quoteClips_impl(form: FormData): Promise<ClipsQuote> {
  const data = await requireProjectFresh(str(form, "projectSlug"));
  const { todo, skipped, unrecorded, unapproved } = planClips(data, episodeOf(data, form), form);
  const shots = todo.map((t) => ({
    id: t.shot.id,
    usd: costOf(t.plan),
    ms: t.length.ms,
    source: t.length.source,
    tooLong: t.length.tooLong,
    checks: t.checks,
  }));
  if (shots.some((s) => !Number.isFinite(s.usd)))
    throw new UserFacingError("The price of these clips could not be worked out. Nothing was started.");
  return { ok: true, shots, skipped, unrecorded, unapproved: unapproved.length };
}

export type FilmResult =
  | {
      ok: true;
      message: string;
      started: string[];
      waiting: string[];
      skipped: Array<{ id: string; why: string }>;
      /** the run is recorded to be told about when it is done (email / push, when they are set up) */
      told: boolean;
    }
  | Exclude<ActionResult, { ok: true }>;

async function filmShots_impl(form: FormData): Promise<FilmResult> {
  const slug = str(form, "projectSlug");
  const user = await requireUser();
  const first = await requireProjectFresh(slug);
  const episode = episodeOf(first, form);
  const planned = planClips(first, episode, form);

  if (planned.todo.some((t) => t.plan.spend.paidCount > 0)) {
    const total = planned.todo.reduce((s, t) => s + costOf(t.plan), 0);
    const raw = str(form, "confirmedTotalUsd");
    const confirmed = Number(raw);
    if (!Number.isFinite(total))
      throw new UserFacingError("The price of these clips could not be worked out. Nothing was started.");
    if (!raw || !Number.isFinite(confirmed) || confirmed + 1e-9 < total) {
      const price = planned.todo.reduce((s, t) => s + (userPrice(costOf(t.plan)) ?? 0), 0);
      throw new UserFacingError(
        `The price is now $${price.toFixed(2)}. Confirm again to film these shots. Nothing was started.`,
      );
    }
  }

  const checked = planned.todo.filter((t) => t.checks.length);
  if (checked.length && str(form, "preSpend") !== "1")
    throw new UserFacingError(
      `Confirm the checks before spending: ${checked
        .slice(0, 2)
        .map((t) => `${t.shot.shotCode}: ${t.checks[0]}`)
        .join("; ")}${checked.length > 2 ? ` and ${checked.length - 2} more` : ""}. Nothing was started.`,
    );

  // each Shot takes its clip's length (it never makes the Shot's picture out of date)
  const repo = await getRepo();
  for (const t of planned.todo)
    if (t.shot.targetDurationMs !== t.length.ms || t.shot.durationMode !== "manual")
      await repo.upsert(
        first.project.id,
        "shots",
        shotSchema.parse({
          ...t.shot,
          targetDurationMs: t.length.ms,
          durationMode: "manual",
          updatedAt: new Date().toISOString(),
        }),
      );

  const candidates = await getCandidateRepo();
  const config = getGenerationConfig();
  const registry = getRegistry();
  const batch = await sendShotBatch({
    slug,
    order: planned.todo.map((t) => ({ id: t.shot.id, code: t.shot.shotCode, usd: costOf(t.plan) })),
    plan: (now) => {
      const p = planClips(now, episodeOf(now, form), form);
      return {
        todo: new Map(p.todo.map((t) => [t.shot.id, t])),
        why: new Map(p.skipped.map((x) => [x.id, x.why])),
      };
    },
    submit: async (t, data, projectRevision, waitForSlot) =>
      submitCandidateSet({
        data,
        shotId: t.shot.id,
        registry,
        config,
        generation: await getGenerationRepo(),
        candidates,
        selections: [t.selection],
        acknowledgeAll: true,
        // confirmed on their own above (the creator ticked them, having seen them with the price)
        acknowledgePreSpend: str(form, "preSpend") === "1",
        confirmedTotalUsd: t.plan.spend.paidCount > 0 ? t.plan.spend.totalUsd : null,
        title: "Clip of the shot",
        // a picture chosen meanwhile (another tab) refuses the clip rather than mixing two first frames
        currentProductionFrameId: async () =>
          (await (await getProductionFrameRepo()).listForProject(data.project.id)).selections.find(
            (x) => x.shotId === t.shot.id,
          )?.productionFrameId ?? null,
        // the mark by which a finished clip becomes the Shot's clip (see autoUseShotClips)
        purpose: EPISODE_CLIPS_PURPOSE,
        userId: user.kind === "supabase" ? user.id : null,
        projectRevision,
        generationPurpose: "animate_production_frame",
        waitForSlot,
      }),
  });
  const { started, waiting } = batch;
  const skipped = [...planned.skipped, ...batch.skipped];
  const data = first;
  const runTries = batch.tries;
  const told =
    runTries.length > 0 &&
    (await recordRun({
      projectId: data.project.id,
      title: `${episode.title || "Episode"}: filming`,
      path: `/projects/${slug}/film?ep=${episode.slug}`,
      attemptIds: runTries,
    }));
  revalidatePath(`/projects/${slug}`, "layout");
  const s = (n: number) => (n === 1 ? "" : "s");
  const not = skipped.length
    ? ` Not filmed: ${skipped
        .slice(0, 3)
        .map((x) => x.why)
        .join("; ")}${skipped.length > 3 ? ` and ${skipped.length - 3} more` : ""}.`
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
          ? `Every slot is busy: ${waiting.length} clip${s(waiting.length)} wait${waiting.length === 1 ? "s" : ""} on the server and start on their own as slots free up. Nothing is charged until each starts.`
          : not.trim() || "Nothing to film."
        : `Filming ${started.length} shot${s(started.length)}.${waiting.length ? ` ${waiting.length} more wait${waiting.length === 1 ? "s" : ""} on the server for a free slot (the page can be closed).` : ""}${not}`,
  };
}

async function approveForFilming_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const { unapproved } = planClips(data, episodeOf(data, form), form);
  if (!unapproved.length) return { ok: true, message: "Every shot ready to film is approved." };
  const repo = await getRepo();
  const now = new Date().toISOString();
  for (const shot of unapproved)
    await repo.upsert(
      data.project.id,
      "shots",
      shotSchema.parse({
        ...shot,
        approval: {
          ...shot.approval,
          continuityApproved: true,
          performanceApproved:
            shot.audio.dialogueLineIds.length > 0 ? true : shot.approval.performanceApproved,
        },
        updatedAt: now,
      }),
    );
  revalidatePath(`/projects/${slug}`, "layout");
  return {
    ok: true,
    message: `Approved ${unapproved.length} shot${unapproved.length === 1 ? "" : "s"} for filming.`,
  };
}

/**
 * STOP (docs/film-every-shot.md): every clip of the episode still being made (or only the shots named) is stopped.
 * One not sent yet is cancelled here and never charged; one already with the engine is asked to stop there (the
 * worker asks the provider; the engine may still charge for what it has already done).
 */
async function stopFilming_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const episode = episodeOf(data, form);
  const only = new Set(str(form, "shotIds").split(",").filter(Boolean));
  const shots = new Set(
    episodeShots(data, episode.id)
      .map((s) => s.id)
      .filter((id) => only.size === 0 || only.has(id)),
  );
  const clips = new Set(
    data.attempts.filter((a) => a.shotId && shots.has(a.shotId) && isAnimationAttempt(a)).map((a) => a.id),
  );
  const generation = await getGenerationRepo();
  // the waiting list too: a clip waiting for a slot is taken off it (cancelled, never charged)
  const active = (await generation.listActiveProjectJobs(data.project.id, { withWaiting: true })).filter(
    (j) => clips.has(j.attemptId),
  );
  const now = new Date().toISOString();
  let unsent = 0;
  let sent = 0;
  for (const job of active) {
    if (job.status === "cancel_requested") continue;
    const after = await generation.requestCancel(job.id, now);
    if (after?.status === "cancelled") unsent++;
    else sent++;
  }
  revalidatePath(`/projects/${slug}`, "layout");
  const s = (n: number) => (n === 1 ? "" : "s");
  return {
    ok: true,
    message:
      unsent + sent === 0
        ? "Nothing is being filmed."
        : [
            unsent ? `${unsent} clip${s(unsent)} not started yet: stopped, never charged.` : "",
            sent
              ? `${sent} clip${s(sent)} already with the engine: asked to stop (the engine may charge for what it has done).`
              : "",
          ]
            .filter(Boolean)
            .join(" "),
  };
}

/**
 * NO CLIP (free): the Shot's picture is held for its length in the edit and the render instead of a clip (a cut to
 * black, a title card, a still insert), so Film never sends it to an engine. `on=0` films it again like any other.
 */
async function setNoClip_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const shot = data.shots.find((s) => s.id === str(form, "shotId"));
  if (!shot) throw new UserFacingError("That shot no longer exists.");
  const on = str(form, "on") === "1";
  if (shot.generation.noClip !== on)
    await (
      await getRepo()
    ).upsert(
      data.project.id,
      "shots",
      shotSchema.parse({
        ...shot,
        generation: { ...shot.generation, noClip: on },
        updatedAt: new Date().toISOString(),
      }),
    );
  revalidatePath(`/projects/${slug}`, "layout");
  return {
    ok: true,
    message: on
      ? `${shot.shotCode} uses its picture, held for its length: nothing is filmed for it.`
      : `${shot.shotCode} will be filmed like the other shots.`,
  };
}

export async function setNoClip(form: FormData): Promise<ActionResult> {
  return runAction(() => setNoClip_impl(form), { name: "setNoClip" });
}

export async function stopFilming(form: FormData): Promise<ActionResult> {
  return runAction(() => stopFilming_impl(form), { name: "stopFilming" });
}

export async function approveForFilming(form: FormData): Promise<ActionResult> {
  return runAction(() => approveForFilming_impl(form), { name: "approveForFilming" });
}

export async function quoteClips(form: FormData): Promise<ClipsQuote> {
  return (await runAction(() => quoteClips_impl(form), { name: "quoteClips" })) as ClipsQuote;
}

export async function filmShots(form: FormData): Promise<FilmResult> {
  return (await runAction(() => filmShots_impl(form), { name: "filmShots" })) as FilmResult;
}
