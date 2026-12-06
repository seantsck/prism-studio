import { filmPace } from "@/domain/film-pace";
import { getRunNotifications } from "./run-notifications";
import "server-only";
import { offScreenLines } from "@/domain/animatic";
import { buildShotContext } from "@/domain/context";
import { clipLengthFor, spokenLength, type ClipLength } from "@/domain/clip-length";
import { animationFreshness } from "@/domain/generation/animation";
import { isOffered } from "@/domain/generation/models/offered";
import { offersTestModels } from "@/domain/generation/reference-studio";
import { isAnimationAttempt } from "@/domain/generation/schemas";
import { productionFrameFreshness } from "@/domain/production-frame";
import { selectedTake } from "@/domain/duration";
import type { Episode, GenerationAttempt, ProjectData, Shot } from "@/domain/schemas";
import { episodeShots } from "@/domain/shot-ready";
import { lipSyncSourceOf } from "@/generation/lipsync-submission";
import { MOCK_FAILURE_SIMULATION_MODELS } from "@/generation/providers/mock";
import { shotPath } from "@/lib/paths";
import { previewUrl } from "@/lib/utils";
import { getCandidateRepo } from "./candidates";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";

/**
 * CLIPS FOR EVERY SHOT (docs/film-every-shot.md), the read side and the step that puts a finished clip to use.
 *
 * A clip is the Shot's picture brought to life (`animate_production_frame`: the picture is its exact first frame).
 * It is as long as the Shot (`clipLengthFor`). A finished clip from this box becomes the Shot's clip (its approved
 * animation attempt) when the Shot has none; a clip chosen by hand is never replaced.
 */
export const EPISODE_CLIPS_PURPOSE = "Made with the clips of every shot of the episode.";

/** The video engines a clip can be made with: image to video, offered and available (test engines where shown). */
export function shotClipEngines() {
  const registry = getRegistry();
  const video = registry
    .models()
    .filter(
      (m) =>
        m.capabilities.video &&
        m.capabilities.modalities.includes("image_to_video") &&
        isOffered(m.provider, m.modelId) &&
        !MOCK_FAILURE_SIMULATION_MODELS.includes(m.modelId) &&
        registry.availabilityOf(m).available,
    );
  const tests = offersTestModels(
    video.map((m) => ({ test: m.kind === "mock", available: true })),
    getGenerationConfig().mock.showBesideRealModels === true,
  );
  return video
    .filter((m) => m.kind !== "mock" || tests)
    .map((m) => ({
      value: `${m.provider}/${m.modelId}`,
      label: m.displayName,
      paid: registry.billsMoney(m),
      test: m.kind === "mock",
      caps: m.capabilities.video!,
    }));
}

/** The Shot's clip tries, newest first. */
export const clipTries = (data: ProjectData, shotId: string): GenerationAttempt[] =>
  data.attempts
    .filter((a) => a.shotId === shotId && isAnimationAttempt(a))
    .sort((a, b) => b.attemptNumber - a.attemptNumber);

const inFlight = (a: GenerationAttempt) => a.status === "queued" || a.status === "running";

/** Whether each of the Shot's lines has a recorded take (a Shot with none has nothing to record). */
export function linesRecorded(data: ProjectData, shot: Shot): boolean {
  return shot.audio.dialogueLineIds.every((id) => !!selectedTake(data.takes, id)?.durationMs);
}

/** The creator's sign-off a clip needs: continuity, and the performance of a Shot with lines. */
export const approvedForFilming = (s: Shot) =>
  s.approval.continuityApproved && (s.audio.dialogueLineIds.length === 0 || s.approval.performanceApproved);

/** The Shot's clip length with each engine. */
export function clipLengths(
  data: ProjectData,
  shot: Shot,
  engines: ReadonlyArray<{ value: string; caps: Parameters<typeof clipLengthFor>[2] }>,
): Record<string, ClipLength | null> {
  const spoken = spokenLength(shot, data.dialogueLines, data.takes);
  return Object.fromEntries(engines.map((e) => [e.value, clipLengthFor(shot, spoken, e.caps)]));
}

export interface ClipShot {
  id: string;
  code: string;
  title: string;
  href: string;
  pictureUrl: string | null;
  /** the Shot's clip (its approved animation), playable */
  clip: { attemptId: string; url: string | null; outOfDate: boolean } | null;
  making: boolean;
  /** when the clip being made started (its job's start, else when it was asked for); null when none is being made */
  startedAt: string | null;
  /** when its newest try was asked for (null: never filmed) */
  lastTryAt: string | null;
  /** asked for, but no worker has started it yet */
  queued: boolean;
  /** on the server's waiting list: started by the worker when one of the project's slots frees up */
  waiting: boolean;
  /** a clip finished a moment ago and is being put in place (the page keeps refreshing) */
  finishing: boolean;
  failed: string | null;
  /** its last try was stopped by the creator (never a failure) */
  stopped: boolean;
  /** why it cannot be filmed now (no picture, picture out of date) */
  problem: string | null;
  hasLines: boolean;
  /** every line of it is recorded (a clip needs a take for each line) */
  recorded: boolean;
  /** the creator approved it for filming (continuity; and the performance, when it has lines) */
  approved: boolean;
  /** no clip: its picture is held for its length in the edit (a cut to black, a title card); never filmed */
  noClip: boolean;
  /** how many of its tries failed (a shot the engine keeps failing is offered "no clip" plainly) */
  failures: number;
  lengths: Record<string, ClipLength | null>;
}

export interface EpisodeClipsState {
  scenes: Array<{ id: string; number: string; heading: string; shots: ClipShot[] }>;
  engines: Array<{ value: string; label: string; paid: boolean; test: boolean }>;
  suggested: string;
  atOnce: number;
  activeInProject: number;
  /**
   * How long a clip usually takes with each engine in this project, in seconds: the median of its finished clips'
   * start-to-finish times (the last 20). null for an engine with no finished clip yet: no estimate is made up.
   */
  typicalSeconds: Record<string, number | null>;
  /**
   * How fast a run gets through its shots with each engine here, in seconds per shot: the median time between one
   * clip finishing and the next (see film-pace.ts). null when there are too few finished clips to go by.
   */
  paceSeconds: Record<string, number | null>;
  /** shots being filmed or waiting here are in a run the creator will be told about when it's done */
  watched: boolean;
  /** shots whose lines play while their speaker is not in the shot (the rough cut's warning) */
  offScreen: Array<{ shotId: string; shotCode: string; speakers: string[] }>;
}

/** The median of a list of numbers (null for none). */
export function median(values: number[]): number | null {
  if (!values.length) return null;
  const v = [...values].sort((a, b) => a - b);
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

const FINISHING_MS = 10 * 60_000;

/**
 * When a clip not started yet was asked for: when it was sent, or, for one that waited on the list, when the worker
 * released it (its due time then), so its time does not count the wait.
 */
function askedAt(job: { createdAt: string; nextRunAt: string }): string {
  const released = Date.parse(job.nextRunAt);
  return released > Date.parse(job.createdAt) && released <= Date.now() ? job.nextRunAt : job.createdAt;
}

export async function episodeClipsState(data: ProjectData, episode: Episode): Promise<EpisodeClipsState> {
  const generation = await getGenerationRepo({ startInlineWorker: false });
  // the waiting list too: a shot waiting for a slot on the server is shown as such
  const active = await generation.listActiveProjectJobs(data.project.id, { withWaiting: true });
  const jobs = new Set(active.map((j) => j.attemptId));
  const jobOf = new Map(active.map((j) => [j.attemptId, j]));
  const engines = shotClipEngines();
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const frames = new Map((data.productionFrames ?? []).map((f) => [f.id, f]));
  const chosen = new Map((data.productionFrameSelections ?? []).map((x) => [x.shotId, x.productionFrameId]));
  const recent = new Date(Date.now() - FINISHING_MS).toISOString();
  const scenes = data.scenes.filter((s) => s.episodeId === episode.id).sort((a, b) => a.order - b.order);
  const shots = episodeShots(data, episode.id);
  // the engine the Episode's clips were made with, newest first; else the cheapest paid one offered; else the first
  const used = data.attempts
    .filter((a) => isAnimationAttempt(a) && shots.some((s) => s.id === a.shotId) && a.status === "succeeded")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((a) => `${a.provider}/${a.model}`)
    .find((v) => engines.some((e) => e.value === v));
  const suggested = used ?? engines.find((e) => e.paid && !e.test)?.value ?? engines[0]?.value ?? "";

  // how long each engine's clips take here: only engines that have finished a clip in this project are asked about
  const animations = new Set(data.attempts.filter(isAnimationAttempt).map((a) => a.id));
  const finishedWith = new Set(
    data.attempts
      .filter((a) => animations.has(a.id) && a.status === "succeeded")
      .map((a) => `${a.provider}/${a.model}`),
  );
  const typicalSeconds: Record<string, number | null> = {};
  const paceSeconds: Record<string, number | null> = {};
  for (const e of engines) {
    typicalSeconds[e.value] = null;
    paceSeconds[e.value] = null;
    if (!finishedWith.has(e.value)) continue;
    const [provider, ...rest] = e.value.split("/");
    const rows = await generation.listProjectGenerations(data.project.id, {
      provider,
      model: rest.join("/"),
      statuses: ["succeeded"],
      limit: 20,
    });
    const times = rows
      .filter((x) => animations.has(x.attempt.id) && x.job?.completedAt)
      .map((x) => (Date.parse(x.job!.completedAt!) - Date.parse(x.job!.startedAt ?? x.job!.createdAt)) / 1000)
      .filter((t) => Number.isFinite(t) && t >= 0);
    const m = median(times);
    typicalSeconds[e.value] = m === null ? null : Math.max(1, Math.round(m));
    paceSeconds[e.value] = filmPace(
      rows.filter((x) => animations.has(x.attempt.id) && x.job?.completedAt).map((x) => x.job!.completedAt!),
    );
  }

  const rowOf = (shot: Shot): ClipShot => {
    const ctx = buildShotContext(data, shot.id);
    const tries = clipTries(data, shot.id);
    const newest = tries[0] ?? null;
    const approved = tries.find((a) => a.approved) ?? null;
    const frame = frames.get(chosen.get(shot.id) ?? "");
    // the try being made now, and its job
    const live = tries.map((a) => jobOf.get(a.id)).find((j) => !!j) ?? null;
    const pictureCurrent =
      !!ctx.selectedProductionFrame &&
      productionFrameFreshness(ctx, ctx.selectedProductionFrame).status !== "stale";
    return {
      id: shot.id,
      code: shot.shotCode,
      title: shot.title,
      href: shotPath(data.project.slug, episode.slug, shot.id),
      pictureUrl: previewUrl(assets.get(frame?.assetId ?? "")),
      clip: approved
        ? {
            attemptId: approved.id,
            url: approved.outputAssetId ? `/api/assets/${approved.outputAssetId}` : null,
            outOfDate: animationFreshness(ctx, approved).status !== "fresh",
          }
        : null,
      making: tries.some((a) => jobs.has(a.id) || inFlight(a)),
      // a clip waiting on the server's list has not started: its time starts when the worker releases it
      startedAt: live && !live.waitingForSlot ? (live.startedAt ?? askedAt(live)) : null,
      lastTryAt: newest?.createdAt ?? null,
      queued: !!live && !live.startedAt,
      waiting: !!live?.waitingForSlot,
      finishing: !approved && !!newest && newest.status === "succeeded" && newest.createdAt >= recent,
      failed: newest && !approved && newest.status === "failed" ? "The last try did not finish." : null,
      stopped: !!newest && !approved && newest.status === "cancelled",
      problem: !ctx.selectedProductionFrame
        ? "It has no picture yet."
        : !pictureCurrent
          ? "Its picture is out of date: make it again first."
          : null,
      hasLines: shot.audio.dialogueLineIds.length > 0,
      recorded: linesRecorded(data, shot),
      approved: approvedForFilming(shot),
      noClip: shot.generation.noClip,
      failures: tries.filter((a) => a.status === "failed").length,
      lengths: clipLengths(data, shot, engines),
    };
  };

  return {
    scenes: scenes
      .map((scene) => ({
        id: scene.id,
        number: scene.sceneNumber,
        heading: scene.slugline,
        shots: shots.filter((s) => s.sceneId === scene.id).map(rowOf),
      }))
      .filter((s) => s.shots.length > 0),
    engines: engines.map((e) => ({ value: e.value, label: e.label, paid: e.paid, test: e.test })),
    suggested,
    atOnce: getGenerationConfig().limits.maxActivePerProject,
    activeInProject: active.filter((j) => !j.waitingForSlot).length,
    typicalSeconds,
    paceSeconds,
    watched: await watchedHere(
      data.project.id,
      active.map((j) => j.attemptId),
    ),
    offScreen: offScreenLines(data, episode.id),
  };
}

/** whether an in-flight clip of the project is in a run waiting to be told about (false when nothing is in flight) */
async function watchedHere(projectId: string, inFlight: string[]): Promise<boolean> {
  if (!inFlight.length) return false;
  try {
    const runs = await (await getRunNotifications()).openRuns(projectId);
    const covered = new Set(runs.flatMap((r) => r.attemptIds));
    return inFlight.some((id) => covered.has(id));
  } catch {
    return false;
  }
}

export async function episodeClipsStateOrNull(data: ProjectData, episode: Episode) {
  try {
    return await episodeClipsState(data, episode);
  } catch (err) {
    console.error("[episode-clips] the clips box could not be read", { episodeId: episode.id, err });
    return null;
  }
}

/**
 * A finished clip made by this box becomes the Shot's clip when the Shot has none (the same approval "Use as Shot
 * Clip" makes, recorded on its set). Only the Shot's newest try, only when nothing of the Shot is being made, and only
 * when it is still made from the Shot as it stands. Returns the project read again when anything changed.
 */
export async function autoUseShotClips(data: ProjectData, episodeId: string): Promise<ProjectData> {
  const todo: Array<{ attemptId: string }> = [];
  // lip sync on the clip (docs/lip-sync-dub.md): a finished dub of the Shot's CURRENT clip becomes its clip (the clip
  // it was made from stays as history); a dub of a clip that is no longer the Shot's clip is never used by itself
  const dubs: Array<{ attemptId: string }> = [];
  for (const shot of episodeShots(data, episodeId)) {
    const tries = clipTries(data, shot.id);
    const current = tries.find((a) => a.approved);
    const dub = tries.find(
      (a) => a.status === "succeeded" && !!a.outputAssetId && !!current && lipSyncSourceOf(a) === current.id,
    );
    if (dub && animationFreshness(buildShotContext(data, shot.id), dub).status === "fresh")
      dubs.push({ attemptId: dub.id });
    if (tries.some((a) => a.approved) || tries.some(inFlight)) continue;
    const newest = tries[0];
    if (!newest || newest.status !== "succeeded" || !newest.outputAssetId) continue;
    if (animationFreshness(buildShotContext(data, shot.id), newest).status !== "fresh") continue;
    todo.push({ attemptId: newest.id });
  }
  if (!todo.length && !dubs.length) return data;
  const generation = await getGenerationRepo({ startInlineWorker: false });
  const candidates = await getCandidateRepo({ startInlineWorker: false });
  let used = 0;
  for (const d of dubs) {
    try {
      // read again just before writing: the dub must still be of the Shot's current clip
      const view = await generation.getAttemptView(d.attemptId);
      if (!view || view.attempt.approved || view.attempt.status !== "succeeded") continue;
      const shotTries = await generation.listShotAttempts(view.attempt.shotId!);
      const current = shotTries.find((v) => v.attempt.approved)?.attempt;
      if (!current || lipSyncSourceOf(view.attempt) !== current.id) continue;
      await generation.reviewAttempt(d.attemptId, {
        status: "approved",
        categories: [],
        reason: "",
        notes: view.attempt.notes,
        now: new Date().toISOString(),
      });
      used++;
    } catch (err) {
      console.error("[episode-clips] a finished lip sync could not be used", { attemptId: d.attemptId, err });
    }
  }
  for (const t of todo) {
    try {
      const made = await candidates.findSetForAttempt(t.attemptId);
      if (made?.set.purpose !== EPISODE_CLIPS_PURPOSE) continue;
      // read again just before writing: a clip chosen meanwhile is never replaced
      const view = await generation.getAttemptView(t.attemptId);
      if (!view || view.attempt.approved) continue;
      const now = new Date().toISOString();
      await generation.reviewAttempt(t.attemptId, {
        status: "approved",
        categories: [],
        reason: "",
        notes: view.attempt.notes,
        now,
      });
      // made automatically, not by a person
      await candidates.recordPromotion(made.set.id, t.attemptId, null, now);
      used++;
    } catch (err) {
      console.error("[episode-clips] a finished clip could not be used", { attemptId: t.attemptId, err });
    }
  }
  if (!used) return data;
  const { requireProjectFresh } = await import("./repo");
  return requireProjectFresh(data.project.slug);
}
