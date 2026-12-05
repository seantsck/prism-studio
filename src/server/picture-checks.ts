import "server-only";
import type { MemoryRepository } from "@/data/memory-repository";
import {
  MemoryPictureChecks,
  PostgresPictureChecks,
  type NewCheck,
  type PictureCheck,
  type PictureCheckOwner,
} from "@/data/picture-checks";
import { rlsPreamble } from "@/data/postgres-repository";
import { buildShotContext } from "@/domain/context";
import { assembleGenerationPackage } from "@/domain/generation-package";
import { checkEstimateUsd, pictureCheckInputs, type CheckProblem } from "@/domain/picture-check";
import type { Episode, ProjectData } from "@/domain/schemas";
import { episodeShots } from "@/domain/shot-ready";
import { LocalDiskSink } from "@/generation/sink";
import { PictureChecker } from "@/generation/picture-checker";
import { consoleLogger } from "@/generation/log";
import type { OpenAIResponse, OpenAITransport } from "@/continuity/providers/openai/transport";
import { persistenceMode } from "@/lib/supabase/config";
import { requireUser } from "./auth";
import { getPool } from "./db";
import { getRepo } from "./repo";

/**
 * PICTURE CHECKS (docs/picture-checks.md), the creator's side: which Shot pictures of an Episode have been checked and
 * what was found, and the checks to ask for (each with everything it needs frozen on it, and its most-it-can-cost).
 * In memory/demo mode the checks run in-process against a free test checker that answers "looks right".
 */
declare global {
  var __prismPictureCheckStores:
    WeakMap<MemoryRepository, { store: MemoryPictureChecks; checker: PictureChecker }> | undefined;
}

/** The free in-process stand-in: it sees nothing wrong (it looks at nothing). */
class TestCheckTransport implements OpenAITransport {
  async create(): Promise<OpenAIResponse> {
    return {
      text: JSON.stringify({
        style_matches: "unsure",
        style_note: "",
        people_seen: 0,
        single_image: true,
        characters: [],
        speaker_visible: "unsure",
        lettering: false,
        other_problems: [],
      }),
      status: "completed",
      incompleteReason: null,
      refusal: null,
      usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cachedTokens: 0, totalTokens: 0 },
      responseId: null,
      modelVersion: "prism-test-checker",
    };
  }
}

export async function getPictureChecks(): Promise<PictureCheckOwner> {
  if (persistenceMode() === "memory") return (await memoryChecks()).store;
  const user = await requireUser();
  return new PostgresPictureChecks(getPool(), rlsPreamble({ sub: user.id, email: user.email }));
}

async function memoryChecks() {
  const repo = (await getRepo()) as MemoryRepository;
  const stores = (globalThis.__prismPictureCheckStores ??= new WeakMap());
  let entry = stores.get(repo);
  if (!entry) {
    const store = new MemoryPictureChecks(async (ids) =>
      (await Promise.all(ids.map((id) => repo.findAsset(id)))).flatMap((a) =>
        a ? [{ id: a.id, objectPath: a.objectPath, mime: a.mime }] : [],
      ),
    );
    const disk = new LocalDiskSink();
    const checker = new PictureChecker(
      store,
      (p) => disk.get(p),
      new TestCheckTransport(),
      { enabled: true, maxUsdPerCheck: 1 },
      consoleLogger,
      async () => null,
      0,
    );
    entry = { store, checker };
    stores.set(repo, entry);
  }
  return entry;
}

/** Memory mode: run what is queued now (the in-process stand-in for the worker). */
export async function runMemoryChecks(): Promise<void> {
  if (persistenceMode() !== "memory") return;
  const { checker } = await memoryChecks();
  while ((await checker.round()) > 0) {
    /* until nothing is queued */
  }
}

export interface ShotCheck {
  status: PictureCheck["status"];
  verdict: PictureCheck["verdict"];
  problems: CheckProblem[];
  error: string | null;
  checkedAt: string | null;
}

export interface EpisodeChecks {
  /** per Shot with a picture: the newest check of its CURRENT picture (none: not checked yet) */
  byShot: Map<string, ShotCheck>;
  /** Shots whose current picture has no check yet (or only a stopped one) */
  unchecked: string[];
  /** Shots whose newest check of their current picture could not run (asked again with the unchecked) */
  failed: string[];
  queued: number;
  auto: boolean;
  /** migration 0081 is not applied: the box says so instead of offering checks */
  unavailable: boolean;
}

/** The Shots of the Episode with a picture, and that picture's asset. */
export function currentPictures(
  data: ProjectData,
  episode: Episode,
): Array<{ shotId: string; assetId: string; sceneId: string }> {
  const frames = new Map((data.productionFrames ?? []).map((f) => [f.id, f]));
  const chosen = new Map((data.productionFrameSelections ?? []).map((x) => [x.shotId, x.productionFrameId]));
  return episodeShots(data, episode.id).flatMap((s) => {
    const f = frames.get(chosen.get(s.id) ?? "");
    return f ? [{ shotId: s.id, assetId: f.assetId, sceneId: s.sceneId }] : [];
  });
}

export async function episodeChecks(data: ProjectData, episode: Episode): Promise<EpisodeChecks> {
  const store = await getPictureChecks();
  let all: PictureCheck[];
  let auto = false;
  let unavailable = false;
  try {
    await runMemoryChecks();
    all = await store.list(data.project.id);
    auto = await store.autoOn(data.project.id);
  } catch {
    all = [];
    unavailable = true;
  }
  const byShot = new Map<string, ShotCheck>();
  const unchecked: string[] = [];
  const failed: string[] = [];
  let queued = 0;
  for (const p of currentPictures(data, episode)) {
    // newest first: the newest check of THIS picture (a redone picture starts unchecked)
    const c = all.find(
      (x) => x.shotId === p.shotId && x.frameAssetId === p.assetId && x.status !== "stopped",
    );
    if (!c) {
      unchecked.push(p.shotId);
      continue;
    }
    if (c.status === "queued" || c.status === "running") queued++;
    if (c.status === "failed") failed.push(p.shotId);
    byShot.set(p.shotId, {
      status: c.status,
      verdict: c.verdict,
      problems: c.result?.problems ?? [],
      error: c.error,
      checkedAt: c.finishedAt,
    });
  }
  return { byShot, unchecked, failed, queued, auto, unavailable };
}

/** At most this many checks are asked for on their own per page read (the rest on the next). */
const AUTO_AT_ONCE = 60;

/**
 * The Episode's checks; with "check new pictures on their own" on, the pictures not checked yet are asked for first
 * (the creator turned it on having seen the price per picture). Never fails the page: trouble only means no new checks.
 */
export async function episodeChecksWithAuto(data: ProjectData, episode: Episode): Promise<EpisodeChecks> {
  const checks = await episodeChecks(data, episode);
  if (!checks.auto || checks.unavailable || !checks.unchecked.length) return checks;
  try {
    const user = await requireUser();
    const plans = planChecks(data, episode, checks.unchecked.slice(0, AUTO_AT_ONCE), user.id);
    if (!plans.length) return checks;
    await (await getPictureChecks()).request(plans);
    return await episodeChecks(data, episode);
  } catch (err) {
    console.error("[picture-checks] automatic checks could not be asked for", { err });
    return checks;
  }
}

/**
 * The checks for these Shots' current pictures, ready to ask for, each with its most-it-can-cost. A Shot whose picture
 * is not stored is left out.
 */
export function planChecks(
  data: ProjectData,
  episode: Episode,
  shotIds: readonly string[],
  userId: string,
): NewCheck[] {
  const wanted = new Set(shotIds);
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const now = new Date();
  return currentPictures(data, episode).flatMap((p) => {
    if (!wanted.has(p.shotId)) return [];
    const frame = assets.get(p.assetId);
    if (!frame?.objectPath) return [];
    const pkg = assembleGenerationPackage(buildShotContext(data, p.shotId), now);
    const { brief, referenceAssetIds } = pictureCheckInputs(pkg);
    // only stored pictures are references (the brief's indexes are kept: a missing one is skipped when sent)
    const refs = referenceAssetIds.map((id) => assets.get(id));
    const estimateUsd = checkEstimateUsd({
      frame: { width: frame.width ?? null, height: frame.height ?? null },
      references: refs.map((a) => ({ width: a?.width ?? null, height: a?.height ?? null })),
      brief,
    });
    return [
      {
        projectId: data.project.id,
        userId,
        shotId: p.shotId,
        frameAssetId: p.assetId,
        referenceAssetIds,
        brief,
        estimateUsd,
      },
    ];
  });
}
