import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "@/data/memory-repository";
import { userPrice } from "@/domain/pricing/user-price";
import type { ProjectData, Shot } from "@/domain/schemas";
import { submitCandidateSet } from "@/generation/candidate-set";
import { readGenerationConfig } from "@/generation/config";
import { createRegistry } from "@/generation/registry";
import { LocalDiskSink } from "@/generation/sink";
import { GenerationWorker } from "@/generation/worker";

/**
 * Clips for every shot (docs/film-every-shot.md) through the REAL actions, queue and worker, with the FREE test image
 * and video models. Runway is also listed, as a PAID worker-backed engine with NO key anywhere: the web prices and
 * queues it, and nothing in this file can reach a provider.
 */
vi.setConfig({ testTimeout: 90_000 });
const world = vi.hoisted(() => ({
  repo: null as unknown,
  env: {
    NODE_ENV: "test",
    PRISM_STUDIO_MOCK_STAGE_DELAY_MS: "0",
    PRISM_STUDIO_ENABLE_MOCK_PROVIDER: "1",
    PRISM_STUDIO_GENERATION_PROVIDERS: "mock,openai-image,runway,elevenlabs",
    PRISM_STUDIO_ELEVENLABS_FAKE: "1",
    PRISM_STUDIO_WORKER_BACKED_PROVIDERS: "openai-image,runway",
    PRISM_STUDIO_ALLOW_PAID_GENERATION: "true",
    PRISM_STUDIO_MAX_GENERATION_USD: "2",
    PRISM_STUDIO_MAX_CANDIDATE_SET_USD: "2",
    PRISM_STUDIO_SHOW_TEST_MODELS: "1",
    PRISM_STUDIO_GENERATION_MAX_SUBMITS_PER_MINUTE: "200",
  } as Record<string, string>,
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn(), notFound: vi.fn() }));
vi.mock("@/server/auth", () => ({ requireUser: async () => ({ kind: "memory", id: "tester" }) }));
vi.mock("@/server/repo", async () => {
  const { UserFacingError } = await import("@/server/action-result");
  return {
    getRepo: async () => world.repo,
    requireProjectFresh: async (slug: string) => {
      const r = world.repo as MemoryRepository;
      const data = await r.loadProject(slug);
      if (!data) throw new UserFacingError("That project no longer exists.");
      const pf = await r.productionFrames.listForProject(data.project.id);
      return { ...data, productionFrames: pf.frames, productionFrameSelections: pf.selections };
    },
  };
});
vi.mock("@/server/generation", async () => {
  const { readGenerationConfig: read } = await import("@/generation/config");
  const { createRegistry: create } = await import("@/generation/registry");
  return {
    getGenerationRepo: async () => (world.repo as MemoryRepository).generation,
    getGenerationConfig: () => read(world.env),
    getRegistry: () => create(world.env, read(world.env)),
  };
});
vi.mock("@/server/candidates", () => ({
  getCandidateRepo: async () => (world.repo as MemoryRepository).candidates,
}));
vi.mock("@/server/production-frames", () => ({
  getProductionFrameRepo: async () => (world.repo as MemoryRepository).productionFrames,
}));
vi.mock("@/server/media-qa", () => ({
  getMediaQaRepo: async () => (world.repo as MemoryRepository).mediaQa,
}));
vi.mock("@/server/storage", () => ({
  getUploadStorage: async () => null,
  storageForAsset: async () => null,
  checksum: (b: Uint8Array) => createHash("sha256").update(b).digest("hex"),
}));

import { makeEpisodeFrames, readyEpisodeScene, type EpisodeFramesResult } from "../episode-frame-actions";
import { autoUseShotPictures, episodeFramesState } from "../episode-frames";
import {
  approveForFilming,
  filmShots,
  setNoClip,
  stopFilming,
  quoteClips,
  type ClipsQuote,
  type FilmResult,
} from "../episode-clip-actions";
import { autoUseShotClips, episodeClipsState, median } from "../episode-clips";
import { makeSounds, quoteSounds, type MakeSoundsResult, type SoundsQuote } from "../episode-sound-actions";
import { episodeSoundsState } from "../episode-sounds";
import {
  removeEditItemSound,
  useCurrentBackgrounds,
  useCurrentMusic,
  useCurrentSounds,
} from "../episode-edit-actions";
import {
  makeBackgrounds,
  quoteBackgrounds,
  type BackgroundsQuote,
  type MakeBackgroundsResult,
} from "../episode-background-actions";
import { episodeBackgroundState } from "../episode-background";
import { musicPromptOf } from "@/generation/music-submission";
import { applyStoryLengths, clearStoryLengths, setShotLength } from "../story-length-actions";
import { storyLengthsState } from "../story-lengths";
import {
  chooseMusic,
  makeMusic,
  quoteMusic,
  setMusicStyle,
  type MakeMusicResult,
  type MusicQuote,
} from "../episode-music-actions";
import { episodeMusicState } from "../episode-music";
import { musicDescriptionFor, sceneLengthFor, scenesLengthFor } from "@/domain/music";
import { buildRenderManifest } from "@/domain/edit/render-manifest";
import { editStateFingerprint } from "@/domain/edit/revision";
import {
  backgroundDescriptionFor,
  backgroundLengthFor,
  soundDescriptionFor,
  soundLengthFor,
} from "@/domain/sound";
import { isAnimationAttempt } from "@/domain/generation/schemas";
import { SILENT_MS } from "@/domain/clip-length";
import { buildShotContext } from "@/domain/context";
import { productionFrameFreshness } from "@/domain/production-frame";
import { animationFreshness } from "@/domain/generation/animation";

const SLUG = "ojousama";
const FREE = "mock/mock-image-1";
const VIDEO = "mock/mock-video-1";
const PAID_VIDEO = "runway/gen4_turbo";
const sinkRoot = mkdtempSync(path.join(tmpdir(), "prism-episode-frames-"));
afterAll(() => rmSync(sinkRoot, { recursive: true, force: true }));

let repo: MemoryRepository;
let fetchSpy: ReturnType<typeof vi.spyOn>;
let t = Date.now();

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries({ projectSlug: SLUG, ...fields })) f.set(k, v);
  return f;
};
/** The project as a page reads it: with the Shots' pictures attached. */
const load = async (): Promise<ProjectData> => {
  const data = (await repo.loadProject(SLUG))!;
  const pf = await repo.productionFrames.listForProject(data.project.id);
  return { ...data, productionFrames: pf.frames, productionFrameSelections: pf.selections };
};
const episodeOf = (data: ProjectData) => data.episodes[0]!;
/** What the Shots page shows: finished pictures are put to use first, as the page does. */
const page = async () => {
  const ep = episodeOf(await load()).id;
  const data = await autoUseShotClips(await autoUseShotPictures(await load(), ep), ep);
  return { data, state: await episodeFramesState(data, episodeOf(data)) };
};

/** The free test model only: the paid one has no key and is never executed here. */
async function work(ticks = 8) {
  const env = {
    ...world.env,
    PRISM_STUDIO_GENERATION_PROVIDERS: "mock,elevenlabs",
    PRISM_STUDIO_WORKER_BACKED_PROVIDERS: "",
  };
  const config = readGenerationConfig(env);
  const worker = new GenerationWorker({
    store: repo.generation,
    registry: createRegistry(env, config),
    sink: new LocalDiskSink(sinkRoot),
    config,
    logger: { info() {}, warn() {}, error() {} },
    clock: () => new Date(t),
  });
  for (let i = 0; i < ticks; i++) {
    await worker.tick(5);
    t += 2000;
  }
}

/** Every Scene's part of the details step, in order, as the page sends them. */
async function getReady(weather = "") {
  const { data, state } = await page();
  const ids = state.details.sceneIds;
  for (const [i, sceneId] of ids.entries())
    expect(
      await readyEpisodeScene(
        form({
          episodeId: episodeOf(data).id,
          sceneId,
          weather,
          last: i === ids.length - 1 ? "1" : "",
        }),
      ),
    ).toMatchObject({ ok: true });
  return ids.length;
}

const make = async (model: string, shotIds: string[]) =>
  (await makeEpisodeFrames(
    form({ episodeId: episodeOf(await load()).id, model, shotIds: shotIds.join(",") }),
  )) as Extract<EpisodeFramesResult, { ok: true }>;

/** Every Shot gets its first picture, with the free engine, as Pictures for every shot makes them. */
async function pictureEveryShot() {
  await getReady();
  let waiting = (await load()).shots.map((s) => s.id);
  for (let round = 0; round < 10 && waiting.length; round++) {
    waiting = (await make(FREE, waiting)).waiting;
    await work();
  }
  const { data } = await page();
  expect(data.productionFrameSelections).toHaveLength(data.shots.length);
  return data;
}

const clipsForm = async (model: string, extra: Record<string, string> = {}) =>
  form({ episodeId: episodeOf(await load()).id, model, ...extra });
const quote = async (model: string, extra: Record<string, string> = {}) =>
  (await quoteClips(await clipsForm(model, extra))) as Extract<ClipsQuote, { ok: true }> & { error?: string };
const film = async (model: string, extra: Record<string, string> = {}) =>
  (await filmShots(await clipsForm(model, extra))) as Extract<FilmResult, { ok: true }> & { error?: string };
const clipsOf = (data: ProjectData) => data.attempts.filter((a) => isAnimationAttempt(a));
const hasLines = (s: Shot) => s.audio.dialogueLineIds.length > 0;
/** every line of the Shot has a recorded take (the seed records some, not all) */
const recorded = (data: ProjectData, s: Shot) =>
  s.audio.dialogueLineIds.every(
    (id) => !!data.takes.find((t) => t.dialogueLineId === id && t.selected && !t.archived)?.durationMs,
  );
/** how long the Shot's recorded lines take (the Shot's own timing rule) */
const spokenMs = (data: ProjectData, s: Shot) => {
  const takes = s.audio.dialogueLineIds.map(
    (id) => data.takes.find((t) => t.dialogueLineId === id && t.selected && !t.archived)!.durationMs!,
  );
  return (
    s.audio.preRollMs +
    takes.reduce((a, b) => a + b, 0) +
    (takes.length - 1) * s.audio.interLineGapMs +
    s.audio.postRollMs
  );
};

const approve = async (extra: Record<string, string> = {}) =>
  approveForFilming(form({ episodeId: episodeOf(await load()).id, ...extra }));

/** Films the shots asked for: one press; what waits is on the server, started by the worker as slots free up. */
async function filmAll(model: string, extra: Record<string, string> = {}) {
  const first = await film(model, extra);
  const pid = (await load()).project.id;
  for (let round = 0; round < 40; round++) {
    await work();
    if (!(await repo.generation.listActiveProjectJobs(pid, { withWaiting: true })).length) break;
  }
  return first;
}

beforeEach(async () => {
  repo = new MemoryRepository();
  world.repo = repo;
  fetchSpy = vi.spyOn(globalThis, "fetch");
  // the seed's Shots as a plan from the script leaves them (and 16:9, the shape the test engine draws)
  const data = (await repo.loadProject(SLUG))!;
  const at = new Date(Date.now() - 60_000).toISOString();
  await repo.upsertMany(
    data.project.id,
    "shots",
    data.shots.map((s): Shot => ({
      ...s,
      status: "draft",
      composition: { ...s.composition, aspectRatio: "16:9", movement: "" },
      spatial: { ...s.spatial, subjectBlocking: "", marks: [] },
      continuity: { ...s.continuity, previousShotId: null, weather: "" },
      // as on the hosted project: no length set yet, nothing approved
      targetDurationMs: null,
      approval: { storyboardApproved: false, performanceApproved: false, continuityApproved: false },
      durationMode: "manual",
      updatedAt: at,
    })),
  );
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled(); // no provider is ever reached
  fetchSpy.mockRestore();
});

describe("clips for every shot", () => {
  it("films the shots: each takes its clip's length, its picture is the first frame, and the clip becomes the shot's clip", async () => {
    const data = await pictureEveryShot();
    const silent = data.shots.filter((s) => !hasLines(s));
    const voiced = data.shots.filter((s) => hasLines(s) && recorded(data, s));
    const speaking = data.shots.filter((s) => hasLines(s) && !recorded(data, s));
    expect([silent.length, voiced.length, speaking.length].every((n) => n > 0)).toBe(true);

    // the box: every shot, with its picture and its clip length for each engine
    const state = await episodeClipsState(data, episodeOf(data));
    expect(state.engines.map((e) => e.value)).toEqual(expect.arrayContaining([VIDEO, PAID_VIDEO]));
    const rows = state.scenes.flatMap((s) => s.shots);
    expect(rows).toHaveLength(data.shots.length);
    const silentRow = rows.find((r) => r.id === silent[0]!.id)!;
    expect(silentRow.lengths[VIDEO]).toEqual({ ms: SILENT_MS, source: "silent", tooLong: false });
    expect(rows.find((r) => r.id === speaking[0]!.id)).toMatchObject({
      hasLines: true,
      recorded: false,
      approved: false,
    });
    expect(rows.find((r) => r.id === speaking[0]!.id)!.lengths[VIDEO]!.source).toBe("estimated");

    // nothing is filmed before the creator approves the shots (a clip is a shot's finished output)
    const before = await quote(VIDEO);
    expect(before).toMatchObject({
      ok: true,
      shots: [],
      skipped: [],
      unrecorded: speaking.length,
      unapproved: silent.length + voiced.length,
    });
    expect(await film(VIDEO)).toMatchObject({ ok: true, started: [], message: "Nothing to film." });
    expect(await approve()).toMatchObject({
      ok: true,
      message: `Approved ${silent.length + voiced.length} shots for filming.`,
    });
    const approvedNow = await load();
    for (const shot of [...silent, ...voiced]) {
      const a = approvedNow.shots.find((x) => x.id === shot.id)!.approval;
      expect([a.continuityApproved, a.performanceApproved]).toEqual([true, hasLines(shot)]);
    }
    // a shot whose lines are not recorded is not approved: it waits for its voices
    for (const shot of speaking)
      expect(approvedNow.shots.find((x) => x.id === shot.id)!.approval.continuityApproved).toBe(false);

    const q = await quote(VIDEO);
    expect(q).toMatchObject({ ok: true, skipped: [], unrecorded: speaking.length, unapproved: 0 });
    expect(q.shots.map((s) => s.id).sort()).toEqual([...silent, ...voiced].map((s) => s.id).sort());
    for (const s of q.shots) {
      expect([s.usd, s.checks]).toEqual([0, []]);
      const shot = data.shots.find((x) => x.id === s.id)!;
      if (!hasLines(shot)) expect([s.ms, s.source]).toEqual([SILENT_MS, "silent"]);
      else {
        // as long as its recorded lines, rounded up to a whole second
        const need = spokenMs(data, shot);
        expect(s.source).toBe("voices");
        expect(s.ms % 1000).toBe(0);
        expect(s.ms).toBeGreaterThanOrEqual(need);
        expect(s.ms - need).toBeLessThan(1000);
      }
    }
    // nothing is started or changed by a price
    expect(clipsOf(await load())).toHaveLength(0);
    expect((await load()).shots.every((s) => s.targetDurationMs == null)).toBe(true);

    const r = await filmAll(VIDEO);
    expect(r.started.length).toBeGreaterThan(0);
    const after = (await page()).data;
    for (const shot of [...silent, ...voiced]) {
      const s = after.shots.find((x) => x.id === shot.id)!;
      expect([s.targetDurationMs, s.durationMode]).toEqual([
        q.shots.find((x) => x.id === shot.id)!.ms,
        "manual",
      ]);
      const clips = clipsOf(after).filter((a) => a.shotId === shot.id);
      expect(clips).toHaveLength(1);
      const clip = clips[0]!;
      expect([clip.status, clip.approved]).toEqual(["succeeded", true]);
      // its first frame is the shot's chosen picture, which is still current
      const ctx = buildShotContext(after, shot.id);
      expect(clip.request?.startFrameAssetId).toBe(ctx.selectedProductionFrame!.assetId);
      expect(productionFrameFreshness(ctx, ctx.selectedProductionFrame).status).not.toBe("stale");
      expect(ctx.selectedProductionFrame!.id).toBe(
        data.productionFrameSelections!.find((x) => x.shotId === shot.id)!.productionFrameId,
      );
    }
    // the shots with lines not recorded were not touched
    for (const shot of speaking) {
      expect(clipsOf(after).some((a) => a.shotId === shot.id)).toBe(false);
      expect(after.shots.find((x) => x.id === shot.id)!.targetDurationMs).toBeNull();
    }
    const rowsAfter = (await episodeClipsState(after, episodeOf(after))).scenes.flatMap((s) => s.shots);
    expect(rowsAfter.find((x) => x.id === silent[0]!.id)!.clip).toMatchObject({ outOfDate: false });
    // filming again: the shots with a clip are not filmed twice
    expect(await film(VIDEO)).toMatchObject({
      ok: true,
      started: [],
      waiting: [],
      message: "Nothing to film.",
    });
  });

  it("shows progress: each shot being filmed says when it started; an engine's usual time comes only from its finished clips", async () => {
    await pictureEveryShot();
    await approve();
    // no clip finished with this engine yet: no time is made up
    const before = await episodeClipsState(await load(), episodeOf(await load()));
    expect(before.typicalSeconds[VIDEO]).toBeNull();
    expect(before.scenes.flatMap((s) => s.shots).every((r) => r.startedAt === null && !r.queued)).toBe(true);

    // asked for, not yet picked up by a worker: being made, queued, with the time it was asked for
    const asked = Date.now();
    const r = await film(VIDEO);
    expect(r.started.length).toBeGreaterThan(0);
    const during = (await episodeClipsState(await load(), episodeOf(await load()))).scenes.flatMap(
      (s) => s.shots,
    );
    for (const id of r.started) {
      const row = during.find((x) => x.id === id)!;
      expect(row).toMatchObject({ making: true, queued: true });
      expect(Date.parse(row.startedAt!)).toBeGreaterThanOrEqual(asked - 1000);
    }
    // a shot not asked for has no start time
    expect(during.filter((x) => !r.started.includes(x.id)).every((x) => x.startedAt === null)).toBe(true);

    // once clips finished with it, the engine has a usual time (whole seconds, at least 1); others still have none
    await filmAll(VIDEO);
    const after = await episodeClipsState(await load(), episodeOf(await load()));
    expect(after.typicalSeconds[VIDEO]).toBeGreaterThanOrEqual(1);
    expect(Number.isInteger(after.typicalSeconds[VIDEO])).toBe(true);
    expect(after.typicalSeconds[PAID_VIDEO]).toBeNull();
    // and a pace for a run (time between one clip finishing and the next): only from its own finished clips
    expect(after.paceSeconds[VIDEO]).toBeGreaterThanOrEqual(1);
    expect(after.paceSeconds[PAID_VIDEO]).toBeNull();
    expect(before.paceSeconds[VIDEO]).toBeNull();
    expect(after.scenes.flatMap((s) => s.shots).every((x) => !x.making && x.startedAt === null)).toBe(true);
  });

  it("median: the middle value, the mean of the two middle ones, none for none", () => {
    expect(median([])).toBeNull();
    expect(median([78, 231, 153])).toBe(153);
    expect(median([78, 153, 231, 229])).toBe(191);
  });

  it("a shot whose lines are not recorded waits for its voices; once recorded, it is filmed at their length", async () => {
    const data = await pictureEveryShot();
    const shot = data.shots.find((s) => hasLines(s) && !recorded(data, s))!;
    await approve();
    expect((await quote(VIDEO)).shots.some((s) => s.id === shot.id)).toBe(false);
    // its lines are recorded (a take of 2.5 s for each)
    const model = data.takes[0]!;
    for (const lineId of shot.audio.dialogueLineIds)
      await repo.upsert(data.project.id, "takes", {
        ...model,
        id: crypto.randomUUID(),
        dialogueLineId: lineId,
        durationMs: 2500,
        selected: true,
        archived: false,
      });
    const now = await load();
    expect(recorded(now, shot)).toBe(true);
    // ready, but not approved yet
    expect((await quote(VIDEO)).unapproved).toBe(1);
    await approve();
    const q = await quote(VIDEO);
    const row = q.shots.find((s) => s.id === shot.id)!;
    const need = spokenMs(now, shot);
    expect(row.source).toBe("voices");
    expect(row.ms).toBe(Math.ceil(need / 1000) * 1000);
    await filmAll(VIDEO);
    const after = (await page()).data;
    expect(after.shots.find((x) => x.id === shot.id)!.targetDurationMs).toBe(row.ms);
    expect(clipsOf(after).filter((a) => a.shotId === shot.id && a.approved)).toHaveLength(1);
  });

  it("one scene at a time; a clip not made by this box is never made the shot's clip; a shot with no picture is said", async () => {
    await getReady();
    const data = await load();
    const scene = data.scenes.find((s) => data.shots.some((x) => x.sceneId === s.id && !hasLines(x)))!;
    const inScene = data.shots.filter((s) => s.sceneId === scene.id && (!hasLines(s) || recorded(data, s)));
    // no pictures yet: every shot says why
    const none = await quote(VIDEO, { sceneId: scene.id });
    expect(none.shots).toEqual([]);
    expect(none.skipped.map((x) => x.why).sort()).toEqual(
      data.shots
        .filter((s) => s.sceneId === scene.id)
        .map((s) => `${s.shotCode}: it has no picture yet.`)
        .sort(),
    );
    // pictures for that scene's shots only
    let waiting = data.shots.filter((s) => s.sceneId === scene.id).map((s) => s.id);
    for (let i = 0; i < 10 && waiting.length; i++) {
      waiting = (await make(FREE, waiting)).waiting;
      await work();
    }
    await page();
    expect(await approve({ sceneId: scene.id })).toMatchObject({
      message: `Approved ${inScene.length} shot${inScene.length === 1 ? "" : "s"} for filming.`,
    });
    // only that scene's shots were approved
    expect(
      (await load()).shots.filter((s) => s.sceneId !== scene.id).every((s) => !s.approval.continuityApproved),
    ).toBe(true);
    const q = await quote(VIDEO, { sceneId: scene.id });
    expect(q.shots.map((s) => s.id).sort()).toEqual(inScene.map((s) => s.id).sort());
    // a clip made on the shot's own page is a candidate there, never chosen by this box (made from the shot as it
    // stands, so only where it was made from keeps it from being used)
    const shot = inScene.find((s) => !hasLines(s))!;
    const before = await load();
    await repo.upsert(before.project.id, "shots", {
      ...before.shots.find((s) => s.id === shot.id)!,
      targetDurationMs: 5000,
      durationMode: "manual",
    });
    const fresh = await load();
    const out = await submitCandidateSet({
      data: fresh,
      shotId: shot.id,
      registry: createRegistry(world.env, readGenerationConfig(world.env)),
      config: readGenerationConfig(world.env),
      generation: repo.generation,
      candidates: repo.candidates,
      selections: [{ provider: "mock", modelId: "mock-video-1" }],
      acknowledgeAll: true,
      confirmedTotalUsd: null,
      title: "by hand",
      purpose: "",
      userId: null,
      projectRevision: null,
      generationPurpose: "animate_production_frame",
    });
    expect(out.submitted).toBe(1);
    await work();
    const after = (await page()).data;
    const hand = clipsOf(after).filter((a) => a.shotId === shot.id);
    expect(hand.map((a) => [a.status, a.approved])).toEqual([["succeeded", false]]);
    // it is made from the shot as it stands: only where it was made from keeps it from being used
    expect(animationFreshness(buildShotContext(after, shot.id), hand[0]!).status).toBe("fresh");
  });

  it("a paid engine films only at the total the creator confirmed", async () => {
    const data = await pictureEveryShot();
    const scene = data.scenes.find((s) => data.shots.some((x) => x.sceneId === s.id && !hasLines(x)))!;
    await approve({ sceneId: scene.id });
    const q = await quote(PAID_VIDEO, { sceneId: scene.id });
    expect(q.shots.length).toBeGreaterThan(0);
    expect(q.shots.every((s) => s.ms === SILENT_MS)).toBe(true);
    const total = q.shots.reduce((s, x) => s + x.usd, 0);
    expect(total).toBeGreaterThan(0);
    const price = q.shots.reduce((s, x) => s + userPrice(x.usd)!, 0);
    expect(await film(PAID_VIDEO, { sceneId: scene.id })).toMatchObject({
      ok: false,
      error: `The price is now $${price.toFixed(2)}. Confirm again to film these shots. Nothing was started.`,
    });
    expect(
      await film(PAID_VIDEO, { sceneId: scene.id, confirmedTotalUsd: (total - 0.01).toFixed(4) }),
    ).toMatchObject({ ok: false });
    // refused: nothing started and no length changed
    expect(clipsOf(await load())).toHaveLength(0);
    expect((await load()).shots.every((s) => s.targetDurationMs == null)).toBe(true);
    // the test project stores no reference pictures: a paid clip lists that as a check, confirmed on its own
    expect(q.shots.every((s) => s.checks.length > 0)).toBe(true);
    expect(q.shots[0]!.checks[0]).toMatch(/^No stored reference image for /);
    expect(await film(PAID_VIDEO, { sceneId: scene.id, confirmedTotalUsd: total.toFixed(4) })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^Confirm the checks before spending: .*Nothing was started\.$/),
    });
    expect(clipsOf(await load())).toHaveLength(0);
    const r = await film(PAID_VIDEO, {
      sceneId: scene.id,
      confirmedTotalUsd: total.toFixed(4),
      preSpend: "1",
    });
    expect(r.started.length).toBeGreaterThan(0);
    const queued = clipsOf(await load()).filter((a) => a.status === "queued");
    expect(queued.every((a) => a.provider === "runway")).toBe(true);
    expect(queued).toHaveLength(r.started.length);
  });
});

describe("sound for every shot", () => {
  const soundForm = async (extra: Record<string, string> = {}) =>
    form({ episodeId: episodeOf(await load()).id, ...extra });
  const quoteS = async (extra: Record<string, string> = {}) =>
    (await quoteSounds(await soundForm(extra))) as SoundsQuote & { error?: string };
  const makeS = async (extra: Record<string, string> = {}) =>
    (await makeSounds(await soundForm(extra))) as MakeSoundsResult & { error?: string };
  const soundsNow = async () =>
    (await repo.generation.listSoundAttempts((await load()).project.id)).map((v) => v.attempt);
  const rows = async () =>
    (await episodeSoundsState(await load(), episodeOf(await load()))).scenes.flatMap((s) => s.shots);

  it("waits for each shot's clip; then makes it at the clip's length, from its notes, never touching the clip", async () => {
    await pictureEveryShot();
    // nothing filmed yet: no sound can be made, and nothing is started
    const before = await quoteS();
    expect(before).toMatchObject({ ok: true, shots: [], notFilmed: (await load()).shots.length });
    expect((await rows()).every((r) => r.lengthMs === null && r.sound === null)).toBe(true);

    await approve();
    await filmAll(VIDEO);
    // a finished clip becomes its shot's clip when a page is read
    await page();
    const data = await load();
    const filmed = data.shots.filter((s) => clipsOf(data).some((a) => a.shotId === s.id && a.approved));
    expect(filmed.length).toBeGreaterThan(0);

    // one price: each filmed shot, as long as its clip (to a tenth of a second), at $0.12 a minute
    const q = await quoteS();
    expect(q.shots.map((x) => x.id).sort()).toEqual(filmed.map((s) => s.id).sort());
    expect(q.notFilmed).toBe(data.shots.length - filmed.length);
    for (const x of q.shots) {
      const clip = clipsOf(data).find((a) => a.shotId === x.id && a.approved)!;
      expect(x.ms).toBe(soundLengthFor(clip.durationMs)!.ms);
      expect(x.usd).toBeCloseTo(Math.ceil((x.ms / 1000 / 60) * 0.12 * 10_000) / 10_000, 6);
    }
    const total = q.shots.reduce((s, x) => s + x.usd, 0);

    // never more than confirmed
    expect(await makeS({ confirmedTotalUsd: (total / 2).toFixed(4) })).toMatchObject({ ok: false });
    expect(await soundsNow()).toHaveLength(0);

    // the creator's own words for one shot; Prism's for the rest
    const mine = filmed[0]!;
    const words = "Rain on a tin roof, distant traffic. No speech, no music.";
    const texts = JSON.stringify({ [mine.id]: words });
    let pending = (await makeS({ confirmedTotalUsd: total.toFixed(4), texts })).waiting;
    for (let round = 0; round < 20 && pending.length; round++) {
      await work();
      pending = (await makeS({ shotIds: pending.join(","), confirmedTotalUsd: total.toFixed(4), texts }))
        .waiting;
    }
    await work();
    const made = await soundsNow();
    expect(made).toHaveLength(filmed.length);
    for (const a of made) {
      // a sound is the SHOT'S SOUND, never the shot: no shot attempt, no approval
      expect([a.shotId, a.modality, a.status, a.approved]).toEqual([null, "audio", "succeeded", false]);
      const shot = data.shots.find((s) => s.id === a.soundShotId)!;
      expect(a.prompt).toBe(shot.id === mine.id ? words : soundDescriptionFor(data, shot));
    }
    // a sound is never a voice
    expect(
      (await repo.generation.listVoiceAttempts(data.project.id)).some((v) => v.attempt.soundShotId),
    ).toBe(false);
    // the clips are untouched: still each shot's approved clip
    const after = await load();
    for (const s of filmed)
      expect(clipsOf(after).filter((a) => a.shotId === s.id && a.approved)).toHaveLength(1);

    // the page: every filmed shot has a sound that fits its clip; the words shown are the ones used
    const page1 = await rows();
    for (const r of page1.filter((x) => x.lengthMs !== null))
      expect(r.sound).toMatchObject({ fits: true, url: expect.stringMatching(/^\/api\/assets\//) });
    expect(page1.find((x) => x.id === mine.id)!.description).toBe(words);
    // nothing left to make
    expect((await quoteS()).shots).toEqual([]);

    // Make again: one shot, new words; the newer sound becomes its sound
    const again = "Wind through trees. No speech, no music.";
    const q2 = await quoteS({ shotIds: mine.id, again: "1" });
    expect(q2.shots.map((x) => x.id)).toEqual([mine.id]);
    expect(
      await makeS({
        shotIds: mine.id,
        again: "1",
        texts: JSON.stringify({ [mine.id]: again }),
        confirmedTotalUsd: q2.shots[0]!.usd.toFixed(4),
      }),
    ).toMatchObject({ ok: true, started: [mine.id] });
    await work();
    const twice = (await soundsNow()).filter((a) => a.soundShotId === mine.id);
    expect(twice.map((a) => a.attemptNumber).sort()).toEqual([1, 2]);
    const row = (await rows()).find((x) => x.id === mine.id)!;
    expect(row.description).toBe(again);
    expect(row.sound!.attemptId).toBe(twice.find((a) => a.attemptNumber === 2)!.id);
  });

  it("writes a shot's effects from its own notes, else its action; never its background, speech or music", async () => {
    const data = await load();
    const shot = data.shots[0]!;
    const noted = {
      ...shot,
      audio: { ...shot.audio, ambience: "School hallway murmur", foley: "Sneakers squeak on the floor" },
    };
    // the ambience note belongs to the scene's background, never to the shot's effects
    expect(soundDescriptionFor(data, noted)).toBe(
      "Sneakers squeak on the floor. Only these sounds: no background ambience, no speech, no voices, no music.",
    );
    const bare = { ...shot, audio: { ...shot.audio, ambience: "", foley: "" } };
    expect(soundDescriptionFor(data, bare)).toMatch(
      /^(Sounds of the action: .+|Small natural sounds of movement\.) Only these sounds: no background ambience, no speech, no voices, no music\.$/,
    );
    // a beat that repeats one of the shot's lines is never in a sound's words
    const line = data.dialogueLines.find((l) => l.originalText.trim().length > 3)!;
    const talking = {
      ...bare,
      sceneId: line.sceneId,
      audio: { ...bare.audio, dialogueLineIds: [line.id] },
      storyBeat: "",
      action: { ...bare.action, beats: [{ id: "b", order: 0, atMs: 0, description: line.originalText }] },
    };
    const words = soundDescriptionFor(data, talking);
    expect(words).not.toContain(line.originalText.trim());
    expect(words).not.toContain("Sounds of the action");
    expect(soundLengthFor(null)).toBeNull();
    expect(soundLengthFor(4_040)).toEqual({ ms: 4_000, cut: false });
    expect(soundLengthFor(45_000)).toEqual({ ms: 30_000, cut: true });
    expect(soundLengthFor(200)).toEqual({ ms: 500, cut: false });
  });
});

describe("sound in the episode edit", () => {
  it("puts each shot's current sound under its item; the manifest and render plan carry it below the lines", async () => {
    await pictureEveryShot();
    await approve();
    await filmAll(VIDEO);
    await page();
    const data0 = await load();
    const ep = episodeOf(data0);
    const q = await quoteSounds(form({ episodeId: ep.id }));
    const total = (q as SoundsQuote).shots.reduce((s, x) => s + x.usd, 0);
    let pending = (
      (await makeSounds(form({ episodeId: ep.id, confirmedTotalUsd: total.toFixed(4) }))) as MakeSoundsResult
    ).waiting;
    for (let round = 0; round < 20 && pending.length; round++) {
      await work();
      pending = (
        (await makeSounds(
          form({ episodeId: ep.id, shotIds: pending.join(","), confirmedTotalUsd: total.toFixed(4) }),
        )) as MakeSoundsResult
      ).waiting;
    }
    await work();
    const data = await load();
    const sounds = (await repo.generation.listSoundAttempts(data.project.id)).map((v) => v.attempt);
    expect(sounds.length).toBeGreaterThan(0);

    // an edit of every shot, with no sound yet
    const shots = data.shots.filter((s) => s.episodeId === ep.id);
    const edit = await repo.episodeEdits.create({
      projectId: data.project.id,
      episodeId: ep.id,
      editRate: { num: 24, den: 1 },
      items: shots.map((s) => ({
        shotId: s.id,
        visual: { kind: "none", durationMs: 4000 },
        sourceAudio: "muted",
        performance: [],
        performanceBasis: null,
      })),
      userId: null,
      now: new Date().toISOString(),
    });
    const before = editStateFingerprint(edit);
    // an edit with no sound fingerprints, and builds its manifest, exactly as before sound existed
    expect(buildRenderManifest(data, edit).audio).not.toHaveProperty("sound");

    const editForm = (extra: Record<string, string> = {}) =>
      form({ editId: edit.id, expectedRevision: String(edit.revision), ...extra });
    expect(await useCurrentSounds(editForm())).toMatchObject({ ok: true });
    const after = (await repo.episodeEdits.get(data.project.id, edit.id))!;
    expect(after.revision).toBe(edit.revision + 1);
    for (const item of after.items) {
      const sound = sounds.find((a) => a.soundShotId === item.shotId);
      if (!sound) expect(item.sound ?? null).toBeNull();
      else expect(item.sound).toMatchObject({ attemptId: sound.id });
    }
    expect(editStateFingerprint(after)).not.toBe(before);
    // nothing left to pin
    expect(
      await useCurrentSounds(form({ editId: edit.id, expectedRevision: String(after.revision) })),
    ).toMatchObject({ ok: false, error: "Every item already has its shot's current sound." });

    // the manifest: each sound from its item's start, for the item's length; the render plan mixes it as a sound
    const manifest = buildRenderManifest(data, after);
    const withSound = after.items.filter((i) => i.sound);
    expect(manifest.audio.sound).toHaveLength(withSound.length);
    for (const s of manifest.audio.sound!) {
      const seg = manifest.segments.find((x) => x.kind === "shot" && x.itemId === s.itemId)!;
      expect([s.startMs, s.durationMs]).toEqual([seg.startMs, seg.durationMs]);
      expect(s.assetId).toBe(after.items.find((i) => i.id === s.itemId)!.sound!.assetId);
    }

    // one item's sound removed: explicit silence; the sound itself is kept
    const first = withSound[0]!;
    expect(
      await removeEditItemSound(
        form({ editId: edit.id, expectedRevision: String(after.revision), itemId: first.id }),
      ),
    ).toMatchObject({ ok: true });
    const removed = (await repo.episodeEdits.get(data.project.id, edit.id))!;
    expect(removed.items.find((i) => i.id === first.id)!.sound ?? null).toBeNull();
    expect((await repo.generation.listSoundAttempts(data.project.id)).length).toBe(sounds.length);
  });
});

describe("music for each scene", () => {
  const musicNow = async () =>
    (await repo.generation.listMusicAttempts((await load()).project.id)).map((v) => v.attempt);
  const state = async () => episodeMusicState(await load(), episodeOf(await load()));
  const compose = async (sceneId: string, words?: string) => {
    const extra = { sceneIds: sceneId, ...(words ? { texts: JSON.stringify({ [sceneId]: words }) } : {}) };
    const q = (await quoteMusic(form({ episodeId: episodeOf(await load()).id, ...extra }))) as MusicQuote;
    const total = q.scenes.reduce((s, x) => s + x.usd, 0);
    const r = (await makeMusic(
      form({ episodeId: episodeOf(await load()).id, ...extra, confirmedTotalUsd: total.toFixed(4) }),
    )) as MakeMusicResult;
    await work();
    return { q, r };
  };

  it("every scene is silent until music is made or chosen; own, shared or none; never a voice or a sound", async () => {
    const data0 = await load();
    const before = await state();
    expect(before.scenes.length).toBeGreaterThan(1);
    expect(before.scenes.every((s) => s.choice === "silent" && s.current === null)).toBe(true);
    const [a, b] = before.scenes;

    // asked for by scene only; priced at its length, $0.15 a minute; never above the total confirmed
    expect(await quoteMusic(form({ episodeId: episodeOf(data0).id }))).toMatchObject({ ok: false });
    const q = (await quoteMusic(form({ episodeId: episodeOf(data0).id, sceneIds: a!.id }))) as MusicQuote;
    expect(q.scenes).toEqual([
      { id: a!.id, ms: sceneLengthFor(data0, a!.id).ms, usd: expect.any(Number), covers: [] },
    ]);
    expect(q.scenes[0]!.usd).toBeCloseTo(Math.ceil((q.scenes[0]!.ms / 60_000) * 0.15 * 10_000) / 10_000, 6);
    expect(
      await makeMusic(
        form({
          episodeId: episodeOf(data0).id,
          sceneIds: a!.id,
          confirmedTotalUsd: (q.scenes[0]!.usd / 2).toFixed(4),
        }),
      ),
    ).toMatchObject({ ok: false });
    expect(await musicNow()).toHaveLength(0);

    // composed: the scene plays its own music; the words used are the ones shown
    const words = "Quiet piano and soft strings, hopeful. No vocals.";
    const { r } = await compose(a!.id, words);
    expect(r.started).toEqual([a!.id]);
    const made = await musicNow();
    expect(made).toHaveLength(1);
    expect([
      made[0]!.shotId,
      made[0]!.musicSceneId,
      made[0]!.modality,
      made[0]!.status,
      made[0]!.prompt,
    ]).toEqual([null, a!.id, "audio", "succeeded", words]);
    const pid = (await load()).project.id;
    expect((await repo.generation.listVoiceAttempts(pid)).some((v) => v.attempt.musicSceneId)).toBe(false);
    expect((await repo.generation.listSoundAttempts(pid)).length).toBe(0);
    let s1 = await state();
    expect(s1.scenes.find((s) => s.id === a!.id)).toMatchObject({
      choice: "own",
      description: words,
      current: { attemptId: made[0]!.id, fromScene: null },
    });
    expect(s1.scenes.find((s) => s.id === b!.id)!.choice).toBe("silent");
    expect(s1.shareable.map((x) => x.attemptId)).toEqual([made[0]!.id]);

    // another scene shares it ("same music as scene N"), free
    expect(await chooseMusic(form({ sceneId: b!.id, choice: made[0]!.id }))).toMatchObject({ ok: true });
    s1 = await state();
    expect(s1.scenes.find((s) => s.id === b!.id)).toMatchObject({
      choice: "other",
      current: { attemptId: made[0]!.id, fromScene: a!.number },
    });
    expect(await musicNow()).toHaveLength(1);
    // silence, then its own again
    expect(await chooseMusic(form({ sceneId: a!.id, choice: "none" }))).toMatchObject({ ok: true });
    expect((await state()).scenes.find((s) => s.id === a!.id)!.choice).toBe("silent");
    expect(await chooseMusic(form({ sceneId: a!.id, choice: "own" }))).toMatchObject({ ok: true });
    expect((await state()).scenes.find((s) => s.id === a!.id)!.choice).toBe("own");
    // music that does not exist cannot be chosen
    expect(
      await chooseMusic(form({ sceneId: b!.id, choice: "00000000-0000-4000-8000-000000000000" })),
    ).toMatchObject({
      ok: false,
    });
  });

  it("writes a scene's music from its summary, else its place and what happens in it; never a spoken line", async () => {
    const data = await load();
    const scene = data.scenes.find((sc) => data.shots.some((x) => x.sceneId === sc.id))!;
    const bare = { ...scene, summary: "", emotionEntering: "", emotionLeaving: "" };
    const lines = data.dialogueLines.filter((l) => l.sceneId === scene.id).map((l) => l.originalText.trim());
    // a shot whose beat is a spoken line contributes nothing; one with real action does
    const withAction = {
      ...data,
      shots: data.shots.map((x, i) =>
        x.sceneId !== scene.id
          ? x
          : {
              ...x,
              storyBeat: "",
              action: {
                ...x.action,
                beats: [
                  {
                    id: `b${i}`,
                    order: 0,
                    atMs: 0,
                    description: i % 2 ? (lines[0] ?? "x") : "The gym doors swing open",
                  },
                ],
              },
            },
      ),
    };
    const words = musicDescriptionFor(bare, withAction);
    expect(words).toContain(scene.slugline.trim());
    expect(words).toContain("The gym doors swing open.");
    for (const line of lines.filter((l) => l.length > 3)) expect(words).not.toContain(line);
    expect(words).toMatch(/No vocals\.$/);
    // a summary and a mood, when written, are used instead
    expect(
      musicDescriptionFor(
        { ...bare, summary: "Yumeko trains alone.", emotionEntering: "calm", emotionLeaving: "resolve" },
        data,
      ),
    ).toBe(
      "Instrumental anime underscore for this scene: Yumeko trains alone. The mood moves from calm to resolve. Subtle and low, made to sit under dialogue. No vocals.",
    );
  });

  it("the edit pins each scene's current music; the manifest plays it over each run of the scene, fading out", async () => {
    const scenes = (await state()).scenes;
    const [a, b] = scenes;
    await compose(a!.id);
    await chooseMusic(form({ sceneId: b!.id, choice: (await musicNow())[0]!.id }));
    const data = await load();
    const ep = episodeOf(data);
    const shots = data.shots.filter((s) => s.episodeId === ep.id);
    const edit = await repo.episodeEdits.create({
      projectId: data.project.id,
      episodeId: ep.id,
      editRate: { num: 24, den: 1 },
      items: shots.map((s) => ({
        shotId: s.id,
        visual: { kind: "none", durationMs: 4000 },
        sourceAudio: "muted",
        performance: [],
        performanceBasis: null,
      })),
      userId: null,
      now: new Date().toISOString(),
    });
    expect(buildRenderManifest(data, edit).audio).not.toHaveProperty("music");
    const before = editStateFingerprint(edit);
    expect(
      await useCurrentMusic(form({ editId: edit.id, expectedRevision: String(edit.revision) })),
    ).toMatchObject({
      ok: true,
    });
    const after = (await repo.episodeEdits.get(data.project.id, edit.id))!;
    const music = (await musicNow())[0]!;
    expect([...after.music!].sort((x, y) => x.sceneId.localeCompare(y.sceneId))).toEqual(
      [a!.id, b!.id].sort().map((sceneId) => ({ sceneId, attemptId: music.id, assetId: expect.any(String) })),
    );
    expect(editStateFingerprint(after)).not.toBe(before);
    expect(
      await useCurrentMusic(form({ editId: edit.id, expectedRevision: String(after.revision) })),
    ).toMatchObject({ ok: false, error: "Every scene already has its current music." });

    // the manifest: scenes a and b sit next to each other and share the piece, so it is ONE run from a's first item
    // to b's last, never restarting at their cut, fading out over the last second
    const m = buildRenderManifest(data, after);
    const segsOf = (sceneId: string) =>
      m.segments.filter(
        (x) =>
          x.kind === "shot" &&
          data.shots.find((s) => s.id === after.items.find((i) => i.id === x.itemId)!.shotId)!.sceneId ===
            sceneId,
      );
    expect(m.audio.music).toHaveLength(1);
    const run = m.audio.music![0]!;
    expect(run.sceneId).toBe(a!.id);
    expect(run.startMs).toBe(segsOf(a!.id)[0]!.startMs);
    expect(run.startMs + run.durationMs).toBe(
      segsOf(b!.id).at(-1)!.startMs + segsOf(b!.id).at(-1)!.durationMs,
    );
    expect(run.fadeMs).toBe(Math.min(1000, Math.floor(run.durationMs / 2)));
  });

  it("composes ONE piece for a run of scenes, as long as all of them; each of them plays it", async () => {
    const before = await state();
    const [a, b, c] = before.scenes;
    // a reaches b and the scenes after it, each with the run's length
    expect(before.scenes[0]!.reach[0]).toMatchObject({ id: b!.id, number: b!.number });
    const data0 = await load();
    const ep = episodeOf(data0).id;
    const extra = { sceneIds: a!.id, through: JSON.stringify({ [a!.id]: b!.id }) };
    const q = (await quoteMusic(form({ episodeId: ep, ...extra }))) as MusicQuote;
    expect(q.scenes).toEqual([
      { id: a!.id, ms: scenesLengthFor(data0, [a!.id, b!.id]).ms, usd: expect.any(Number), covers: [b!.id] },
    ]);
    expect(q.scenes[0]!.ms).toBeGreaterThan(sceneLengthFor(data0, a!.id).ms);
    // a run must go forward
    const back = (await quoteMusic(
      form({ episodeId: ep, sceneIds: b!.id, through: JSON.stringify({ [b!.id]: a!.id }) }),
    )) as MusicQuote;
    expect(back.scenes).toEqual([]);
    expect(back.skipped[0]!.why).toMatch(/later scene/);

    // b was set to silence: composing the run gives it the piece too
    await chooseMusic(form({ sceneId: b!.id, choice: "none" }));
    const r = (await makeMusic(
      form({ episodeId: ep, ...extra, confirmedTotalUsd: q.scenes[0]!.usd.toFixed(4) }),
    )) as MakeMusicResult;
    expect(r.started).toEqual([a!.id]);
    await work();
    const made = await musicNow();
    expect(made).toHaveLength(1);
    expect(made[0]!.musicSceneId).toBe(a!.id);
    expect(made[0]!.packageSnapshot).toMatchObject({ coverSceneIds: [b!.id] });
    const after = await state();
    expect(after.scenes.find((s) => s.id === a!.id)).toMatchObject({
      choice: "own",
      covers: [b!.number],
      current: { attemptId: made[0]!.id },
    });
    expect(after.scenes.find((s) => s.id === b!.id)).toMatchObject({
      choice: "other",
      current: { attemptId: made[0]!.id, fromScene: a!.number },
    });
    expect(after.scenes.find((s) => s.id === c!.id)!.choice).toBe("silent");

    // a newer piece made for b alone takes over b; a keeps the run's piece
    await compose(b!.id, "Tense low drums. No vocals.");
    const newer = (await musicNow()).find((x) => x.musicSceneId === b!.id)!;
    const last = await state();
    expect(last.scenes.find((s) => s.id === b!.id)!.current!.attemptId).toBe(newer.id);
    expect(last.scenes.find((s) => s.id === a!.id)!.current!.attemptId).toBe(made[0]!.id);
  });

  it("sends the episode's style first with every piece; the scene's own words stay as written", async () => {
    const data0 = await load();
    const ep = episodeOf(data0);
    expect((await state()).style).toBe("");
    expect(
      await setMusicStyle(
        form({ episodeId: ep.id, style: "  Gentle piano and strings,   warm 90s anime  " }),
      ),
    ).toMatchObject({ ok: true });
    expect(episodeOf(await load()).musicStyle).toBe("Gentle piano and strings, warm 90s anime");
    const a = (await state()).scenes[0]!;
    const words = "Quiet and hopeful. No vocals.";
    await compose(a.id, words);
    const made = (await musicNow())[0]!;
    expect(made.prompt).toBe(`Style of the whole score: Gentle piano and strings, warm 90s anime. ${words}`);
    expect(made.packageSnapshot).toMatchObject({
      text: words,
      style: "Gentle piano and strings, warm 90s anime",
    });
    expect((await state()).scenes[0]!.description).toBe(words);
    expect(musicPromptOf("x".repeat(2000), "s").length).toBe(1000);
  });
});

describe("a background for each scene", () => {
  const backgroundsNow = async () =>
    (await repo.generation.listAmbienceAttempts((await load()).project.id)).map((v) => v.attempt);
  const bgState = async () => episodeBackgroundState(await load(), episodeOf(await load()));

  it("is made once per scene as a loop, as long as the scene (at most 30 s), and repeated under it in the edit", async () => {
    await pictureEveryShot();
    await approve();
    await filmAll(VIDEO);
    await page();
    const data0 = await load();
    const ep = episodeOf(data0);
    const before = await bgState();
    expect(before.scenes.every((s) => s.current === null)).toBe(true);
    const filmed = before.scenes.filter((s) => s.filmed);
    expect(filmed.length).toBeGreaterThan(0);
    const scene = filmed[0]!;
    expect(scene.pieceMs).toBe(backgroundLengthFor(sceneLengthFor(data0, scene.id).ms));
    expect(scene.description).toMatch(/loops smoothly\. No speech, no voices, no music, no sudden sounds\.$/);

    const q = (await quoteBackgrounds(form({ episodeId: ep.id, sceneIds: scene.id }))) as BackgroundsQuote;
    expect(q.scenes).toEqual([{ id: scene.id, ms: scene.pieceMs, usd: expect.any(Number) }]);
    expect(q.scenes[0]!.usd).toBeCloseTo(Math.ceil((scene.pieceMs / 60_000) * 0.12 * 10_000) / 10_000, 6);
    expect(
      await makeBackgrounds(
        form({ episodeId: ep.id, sceneIds: scene.id, confirmedTotalUsd: (q.scenes[0]!.usd / 2).toFixed(4) }),
      ),
    ).toMatchObject({ ok: false });
    const r = (await makeBackgrounds(
      form({ episodeId: ep.id, sceneIds: scene.id, confirmedTotalUsd: q.scenes[0]!.usd.toFixed(4) }),
    )) as MakeBackgroundsResult;
    expect(r.started).toEqual([scene.id]);
    await work();
    const made = await backgroundsNow();
    expect(made).toHaveLength(1);
    expect([
      made[0]!.ambienceSceneId,
      made[0]!.musicSceneId ?? null,
      made[0]!.modality,
      made[0]!.status,
    ]).toEqual([scene.id, null, "audio", "succeeded"]);
    expect(made[0]!.request).toMatchObject({ purpose: "scene_ambience", durationMs: scene.pieceMs });
    // never a voice, a shot's sound or music
    const pid = data0.project.id;
    expect((await repo.generation.listVoiceAttempts(pid)).some((v) => v.attempt.ambienceSceneId)).toBe(false);
    expect((await repo.generation.listMusicAttempts(pid)).length).toBe(0);
    expect((await bgState()).scenes.find((s) => s.id === scene.id)!.current!.attemptId).toBe(made[0]!.id);

    // the edit: pinned with its piece's length; the manifest lays copies end to end over the scene's run
    const data = await load();
    const shots = data.shots.filter((s) => s.episodeId === ep.id);
    const edit = await repo.episodeEdits.create({
      projectId: data.project.id,
      episodeId: ep.id,
      editRate: { num: 24, den: 1 },
      items: shots.map((s) => ({
        shotId: s.id,
        visual: { kind: "none", durationMs: 12_000 },
        sourceAudio: "muted",
        performance: [],
        performanceBasis: null,
      })),
      userId: null,
      now: new Date().toISOString(),
    });
    expect(buildRenderManifest(data, edit).audio).not.toHaveProperty("background");
    expect(
      await useCurrentBackgrounds(form({ editId: edit.id, expectedRevision: String(edit.revision) })),
    ).toMatchObject({ ok: true });
    const after = (await repo.episodeEdits.get(data.project.id, edit.id))!;
    expect(after.ambience).toEqual([
      { sceneId: scene.id, attemptId: made[0]!.id, assetId: expect.any(String), durationMs: scene.pieceMs },
    ]);
    const m = buildRenderManifest(data, after);
    const segs = m.segments.filter(
      (x) =>
        x.kind === "shot" &&
        data.shots.find((s) => s.id === after.items.find((i) => i.id === x.itemId)!.shotId)!.sceneId ===
          scene.id,
    );
    const copies = m.audio.background!;
    expect(copies[0]!.startMs).toBe(segs[0]!.startMs);
    expect(copies.at(-1)!.startMs + copies.at(-1)!.durationMs).toBe(
      segs.at(-1)!.startMs + segs.at(-1)!.durationMs,
    );
    // end to end, each a whole piece but the last; only the last fades
    for (let k = 1; k < copies.length; k++)
      expect(copies[k]!.startMs).toBe(copies[k - 1]!.startMs + scene.pieceMs);
    expect(copies.slice(0, -1).every((x) => x.fadeMs === 0 && x.durationMs === scene.pieceMs)).toBe(true);
    expect(copies.at(-1)!.fadeMs).toBeGreaterThan(0);
    expect(
      await useCurrentBackgrounds(form({ editId: edit.id, expectedRevision: String(after.revision) })),
    ).toMatchObject({ ok: false, error: "Every scene already has its current background." });
  });

  it("a shot's sound is its effects only; the scene's background comes from its shots' ambience notes", async () => {
    const data = await load();
    const shot = data.shots[0]!;
    const scene = data.scenes.find((x) => x.id === shot.sceneId)!;
    const words = soundDescriptionFor(data, {
      ...shot,
      audio: { ...shot.audio, ambience: "Busy gym, sneakers squeak", foley: "A ball bounces twice" },
    });
    expect(words).toBe(
      "A ball bounces twice. Only these sounds: no background ambience, no speech, no voices, no music.",
    );
    const withNotes = {
      ...data,
      shots: data.shots.map((x) =>
        x.sceneId === scene.id ? { ...x, audio: { ...x.audio, ambience: "Busy gym, sneakers squeak" } } : x,
      ),
    };
    expect(backgroundDescriptionFor(withNotes, scene)).toBe(
      "Busy gym, sneakers squeak. A steady, continuous background that loops smoothly. No speech, no voices, no music, no sudden sounds.",
    );
    expect(backgroundLengthFor(12_340)).toBe(12_300);
    expect(backgroundLengthFor(95_000)).toBe(30_000);
    expect(backgroundLengthFor(1_000)).toBe(3_000);
  });
});

describe("shot lengths from the story", () => {
  const lengths = async () => storyLengthsState(await load(), episodeOf(await load()));
  const lengthForm = async (extra: Record<string, string> = {}) =>
    form({ episodeId: episodeOf(await load()).id, ...extra });

  it("sets every shot not filmed yet to its story length; filming then makes them that long", async () => {
    await pictureEveryShot();
    await approve();
    // one shot filmed first: it is never changed here
    const data0 = await load();
    const first = data0.shots.find((s) => !hasLines(s))!;
    await filmAll(VIDEO, { shotIds: first.id });
    await page();
    const before = await lengths();
    expect(before.engine).not.toBeNull();
    const rows = before.scenes.flatMap((s) => s.shots);
    const filmed = rows.find((r) => r.id === first.id)!;
    expect(filmed.filmed).toBe(true);
    const open = rows.filter((r) => !r.filmed);
    expect(before.toFilm.count).toBe(open.length);
    expect(before.changes).toBe(open.length);
    // silent shots are no longer all the same length; a shot with lines keeps them, with a breath around them
    const silent = open.filter((r) => !r.hasLines);
    expect(new Set(silent.map((r) => r.storyMs)).size).toBeGreaterThan(1);
    for (const r of open) {
      expect(r.storyMs % 1000).toBe(0);
      expect(r.why).not.toBe("");
    }
    const filmedTarget = (await load()).shots.find((s) => s.id === first.id)!.targetDurationMs;

    expect(await applyStoryLengths(await lengthForm())).toMatchObject({ ok: true });
    const after = await lengths();
    expect(after.changes).toBe(0);
    const data = await load();
    for (const r of open) expect(data.shots.find((s) => s.id === r.id)!.targetDurationMs).toBe(r.storyMs);
    expect(data.shots.find((s) => s.id === first.id)!.targetDurationMs).toBe(filmedTarget);
    expect(after.runtimeStoryMs).toBe(after.runtimeNowMs);

    // the Film box now quotes each shot at its story length
    const q = await quote(VIDEO);
    for (const x of q.shots) {
      const r = open.find((o) => o.id === x.id);
      if (r) expect([x.ms, x.source]).toEqual([r.storyMs, "set"]);
    }

    // one shot by hand, then back to automatic; a filmed shot cannot be changed here
    const one = open[0]!;
    const pick = after.choices.find((ms) => ms !== one.storyMs)!;
    expect(await setShotLength(await lengthForm({ shotId: one.id, ms: String(pick) }))).toMatchObject({
      ok: true,
    });
    expect((await load()).shots.find((s) => s.id === one.id)!.targetDurationMs).toBe(pick);
    expect(await setShotLength(await lengthForm({ shotId: one.id, ms: "auto" }))).toMatchObject({ ok: true });
    expect((await load()).shots.find((s) => s.id === one.id)!.targetDurationMs).toBeNull();
    expect(await setShotLength(await lengthForm({ shotId: first.id, ms: String(pick) }))).toMatchObject({
      ok: false,
    });
    expect(await clearStoryLengths(await lengthForm())).toMatchObject({ ok: true });
    const cleared = await load();
    for (const r of open) expect(cleared.shots.find((s) => s.id === r.id)!.targetDurationMs).toBeNull();
    expect(cleared.shots.find((s) => s.id === first.id)!.targetDurationMs).toBe(filmedTarget);
  });
});

describe("the Film waiting list (docs/film-waiting-list.md)", () => {
  it("one press: the free slots start, the rest wait on the server; the worker starts them in turn, no page needed", async () => {
    await pictureEveryShot();
    await approve();
    const ep = episodeOf(await load()).id;
    const pid = (await load()).project.id;
    const atOnce = readGenerationConfig(world.env).limits.maxActivePerProject;
    const r = await film(VIDEO);
    expect(r.started).toHaveLength(atOnce);
    expect(r.waiting.length).toBeGreaterThan(0);
    expect(r.skipped).toEqual([]);
    expect(r.message).toContain("on the server for a free slot");
    // and recorded to be told about when it's done (docs/run-notifications.md)
    expect(r.told).toBe(true);
    expect((await episodeClipsState(await load(), episodeOf(await load()))).watched).toBe(true);

    // each waiting shot is on the server: a clip try with a job that waits, taking no slot
    expect(await repo.generation.listActiveProjectJobs(pid)).toHaveLength(atOnce);
    const all = await repo.generation.listActiveProjectJobs(pid, { withWaiting: true });
    expect(all.filter((j) => j.waitingForSlot)).toHaveLength(r.waiting.length);
    const rows = (await episodeClipsState(await load(), episodeOf(await load()))).scenes.flatMap(
      (x) => x.shots,
    );
    for (const id of r.waiting)
      expect(rows.find((x) => x.id === id)).toMatchObject({ making: true, waiting: true });
    for (const id of r.started) expect(rows.find((x) => x.id === id)).toMatchObject({ waiting: false });
    const state = await episodeClipsState(await load(), episodeOf(await load()));
    expect(state.activeInProject).toBe(atOnce);

    // pressing Film again sends nothing twice: every shot is already on its way
    const again = await film(VIDEO);
    expect(again.started).toEqual([]);
    expect(again.waiting).toEqual([]);

    // other work in the project is not blocked by the list: the waiting clips take no slot
    // (here the slots are full with clips, so the limit, not the list, is what refuses)

    // Stop on one waiting shot: off the list, never charged; the others carry on
    const off = r.waiting[r.waiting.length - 1]!;
    expect(await stopFilming(form({ episodeId: ep, shotIds: off }))).toMatchObject({
      ok: true,
      message: "1 clip not started yet: stopped, never charged.",
    });

    // the worker alone (no page, no further request) films every other shot, never more than the slots at once
    for (let round = 0; round < 40; round++) {
      await work(1);
      const running = await repo.generation.listActiveProjectJobs(pid);
      expect(running.length).toBeLessThanOrEqual(atOnce);
      if (!(await repo.generation.listActiveProjectJobs(pid, { withWaiting: true })).length) break;
    }
    const done = await load();
    const filmed = new Set(
      clipsOf(done)
        .filter((a) => a.status === "succeeded")
        .map((a) => a.shotId),
    );
    for (const id of [...r.started, ...r.waiting.filter((x) => x !== off)]) expect(filmed.has(id)).toBe(true);
    expect(filmed.has(off)).toBe(false);
    expect(clipsOf(done).find((a) => a.shotId === off)?.status).toBe("cancelled");
  });
});

describe("no clip: a shot's picture held instead (a cut to black)", () => {
  it("is never filmed, counts as done on the Film page, and can be filmed again", async () => {
    await pictureEveryShot();
    await approve();
    const black = (await load()).shots[0]!;
    expect(await setNoClip(form({ shotId: black.id, on: "1" }))).toMatchObject({ ok: true });
    expect((await load()).shots.find((s) => s.id === black.id)!.generation.noClip).toBe(true);
    // not priced, not filmed
    const q = await quote(VIDEO);
    expect(q.shots.map((x) => x.id)).not.toContain(black.id);
    const r = await film(VIDEO);
    expect([...r.started, ...r.waiting]).not.toContain(black.id);
    expect(clipsOf(await load()).filter((a) => a.shotId === black.id)).toEqual([]);
    const row = (await episodeClipsState(await load(), episodeOf(await load()))).scenes
      .flatMap((x) => x.shots)
      .find((x) => x.id === black.id)!;
    expect(row).toMatchObject({ noClip: true, making: false, clip: null });
    // switched back: filmed like the others
    expect(await setNoClip(form({ shotId: black.id, on: "" }))).toMatchObject({ ok: true });
    expect((await quote(VIDEO)).shots.map((x) => x.id)).toContain(black.id);
  });
});

describe("stop filming", () => {
  it("stops every clip of the episode not started yet (never charged), or only the shots named", async () => {
    await pictureEveryShot();
    await approve();
    const ep = episodeOf(await load()).id;
    // asked for, not yet picked up by a worker
    const r = await film(VIDEO);
    expect(r.started.length).toBeGreaterThan(1);
    const pid = (await load()).project.id;
    const active = async () => (await repo.generation.listActiveProjectJobs(pid)).length;
    expect(await active()).toBe(r.started.length);

    // one shot first
    const one = r.started[0]!;
    const first = await stopFilming(form({ episodeId: ep, shotIds: one }));
    expect(first).toMatchObject({ ok: true, message: "1 clip not started yet: stopped, never charged." });
    expect(await active()).toBe(r.started.length - 1);
    // then the rest
    const rest = await stopFilming(form({ episodeId: ep }));
    // the waiting list too: every shot still waiting on the server is taken off it
    expect(rest.ok && rest.message).toContain(
      `${r.started.length - 1 + r.waiting.length} clips not started yet`,
    );
    expect(await active()).toBe(0);
    expect(await repo.generation.listActiveProjectJobs(pid, { withWaiting: true })).toHaveLength(0);
    expect(await stopFilming(form({ episodeId: ep }))).toMatchObject({
      ok: true,
      message: "Nothing is being filmed.",
    });
    // shown as stopped, never as failed
    const rows = (await episodeClipsState(await load(), episodeOf(await load()))).scenes.flatMap(
      (x) => x.shots,
    );
    const stoppedRows = rows.filter((x) => r.started.includes(x.id));
    expect(stoppedRows.every((x) => x.stopped && x.failed === null)).toBe(true);
    // the worker never runs them
    await work();
    expect(clipsOf(await load()).filter((a) => a.status === "succeeded")).toHaveLength(0);
  });
});
