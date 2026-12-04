import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "@/data/memory-repository";
import { GenerationSubmitError } from "@/data/generation-repository";
import { isProductionFrameAttempt } from "@/domain/generation/schemas";
import { userPrice } from "@/domain/pricing/user-price";
import type { Asset, Character, ProjectData, Shot } from "@/domain/schemas";
import { INDOOR_WEATHER, STILL_CAMERA } from "@/domain/shot-ready";
import { planCandidateSet, submitCandidateSet } from "@/generation/candidate-set";
import { readGenerationConfig } from "@/generation/config";
import { createRegistry } from "@/generation/registry";
import { LocalDiskSink } from "@/generation/sink";
import { GenerationWorker } from "@/generation/worker";

/**
 * Pictures for every Shot of an Episode through the REAL actions, the real queue and worker, and the FREE test image
 * model. GPT Image is also listed, as a PAID worker-backed model with NO key anywhere: the web prices and queues it,
 * and nothing in this file can reach a provider.
 */
vi.setConfig({ testTimeout: 90_000 });
const world = vi.hoisted(() => ({
  repo: null as unknown,
  env: {
    NODE_ENV: "test",
    PRISM_STUDIO_MOCK_STAGE_DELAY_MS: "0",
    PRISM_STUDIO_ENABLE_MOCK_PROVIDER: "1",
    PRISM_STUDIO_GENERATION_PROVIDERS: "mock,openai-image",
    PRISM_STUDIO_WORKER_BACKED_PROVIDERS: "openai-image",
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

import {
  makeEpisodeFrames,
  readyEpisodeScene,
  swapShotPerson,
  type EpisodeFramesResult,
} from "../episode-frame-actions";
import {
  autoUseShotPictures,
  episodeFramesState,
  episodeFramesStateOrNull,
  REFUSED_PICTURE,
  RETRYING_REFUSED,
} from "../episode-frames";

const SLUG = "ojousama";
const FREE = "mock/mock-image-1";
const PAID = "openai-image/gpt-image-2.5-flare";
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
  const data = await autoUseShotPictures(await load(), episodeOf(await load()).id);
  return { data, state: await episodeFramesState(data, episodeOf(data)) };
};
const shotsOf = (s: Awaited<ReturnType<typeof page>>["state"]) => s.scenes.flatMap((x) => x.shots);
const byCode = (data: ProjectData, code: string) => data.shots.find((s) => s.shotCode === code)!;
/** The tries at a picture (the seed also holds three hand-logged attempts of an older kind, which are not). */
const pictures = (data: ProjectData) => data.attempts.filter(isProductionFrameAttempt);

/** The free test model only: the paid one has no key and is never executed here. */
async function work(ticks = 8) {
  const env = {
    ...world.env,
    PRISM_STUDIO_GENERATION_PROVIDERS: "mock",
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

/**
 * The same worker with an engine that turns every request away (too many in a short time), as OpenAI does once its
 * per-minute cap is reached: the mock provider's simulated rate limit. Each tick is one try, and the clock moves past
 * the wait before the next. `environment`: where the deployment says it runs.
 */
async function workTurnedAway(ticks: number, environment = "") {
  const env = {
    ...world.env,
    PRISM_STUDIO_GENERATION_PROVIDERS: "mock",
    PRISM_STUDIO_WORKER_BACKED_PROVIDERS: "",
    PRISM_STUDIO_MOCK_REFUSE_FIRST: "1000",
    ...(environment ? { NEXT_PUBLIC_PRISM_STUDIO_ENVIRONMENT: environment } : {}),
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
  // (the worker's clock is this file's own: it is never behind the moment the job was queued)
  t = Math.max(t, Date.now() + 1000);
  for (let i = 0; i < ticks; i++) {
    await worker.tick(5);
    t += 6 * 60_000;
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

const make = async (model: string, shotIds: string[], confirmedTotalUsd?: number) =>
  (await makeEpisodeFrames(
    form({
      episodeId: episodeOf(await load()).id,
      model,
      shotIds: shotIds.join(","),
      ...(confirmedTotalUsd == null ? {} : { confirmedTotalUsd: confirmedTotalUsd.toFixed(4) }),
    }),
  )) as Extract<EpisodeFramesResult, { ok: true }> & { error?: string };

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
      updatedAt: at,
    })),
  );
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled(); // no provider is ever reached
  fetchSpy.mockRestore();
});

describe("what the pictures step shows before anything is done", () => {
  it("every Shot needs details, and what filling them in would do is said first", async () => {
    const { data, state } = await page();
    const shots = shotsOf(state);
    expect(shots).toHaveLength(14);
    expect(shots.every((s) => s.needsDetails && !s.picture && !s.making)).toBe(true);
    // once filled in, every one of them can be drawn
    expect(shots.flatMap((s) => s.blockers)).toEqual([]);
    expect(state.details.sceneIds).toHaveLength(6);
    expect(state.details.counts).toMatchObject({
      shots: 14,
      links: 13,
      camera: 14,
      weather: 14,
      outdated: 0,
    });
    expect(state.details.looks).toEqual(["Episode 1 — Navy Dinner Suit"]);
    expect(state.details.locations).toEqual(["Hotel Hallway"]);
    expect(state.scenes.map((s) => [s.number, s.outdoors, s.shots.length])).toEqual([
      ["1", true, 3],
      ["2", true, 5],
      ["3", false, 1],
      ["4", false, 3],
      ["5", false, 1],
      ["6", false, 1],
    ]);
    expect(state.engines.map((e) => [e.value, e.paid, e.test])).toContainEqual([FREE, false, true]);
    expect(state.engines.map((e) => [e.value, e.paid, e.test])).toContainEqual([PAID, true, false]);
    expect(state.suggested).toBe(PAID);
    expect([state.atOnce, state.activeInProject]).toEqual([3, 0]);
    // nothing is priced before it can be drawn
    expect(state.prices).toEqual(Object.fromEntries(state.engines.map((e) => [e.value, {}])));
    // nothing was written by looking
    expect((await load()).shots).toEqual(data.shots);
  });
});

describe("filling in what a picture needs", () => {
  it("is done Scene by Scene, fills only what is empty, locks what the Shots are drawn from, and is free", async () => {
    const before = await load();
    expect(await getReady("Light rain just stopped")).toBe(6);
    const after = await load();
    const ordered = [...after.shots].sort(
      (a, b) =>
        after.scenes.find((s) => s.id === a.sceneId)!.order -
          after.scenes.find((s) => s.id === b.sceneId)!.order || a.order - b.order,
    );
    ordered.forEach((s, i) => {
      expect(s.continuity.previousShotId).toBe(i === 0 ? null : ordered[i - 1]!.id);
      expect(s.composition.movement).toBe(STILL_CAMERA);
      const scene = after.scenes.find((x) => x.id === s.sceneId)!;
      expect(s.continuity.weather).toBe(scene.intExt === "INT" ? INDOOR_WEATHER : "Light rain just stopped");
      // written like any other Shot edit: its clock moves
      expect(s.updatedAt > before.shots.find((x) => x.id === s.id)!.updatedAt).toBe(true);
    });
    expect(after.looks.every((l) => l.locked)).toBe(true);
    expect(after.locations.every((l) => l.locked)).toBe(true);
    // everything else is as it was
    const untouched = (s: Shot) => ({
      ...s,
      composition: null,
      spatial: null,
      continuity: null,
      updatedAt: "",
    });
    expect(after.shots.map(untouched)).toEqual(before.shots.map(untouched));
    expect(after.attempts).toEqual(before.attempts);

    const { state } = await page();
    expect(state.details.sceneIds).toEqual([]);
    expect(shotsOf(state).every((s) => !s.needsDetails && s.blockers.length === 0)).toBe(true);
    // now each has its price: the test engine is free, the paid one is not
    for (const s of shotsOf(state)) {
      expect(state.prices[FREE]![s.id]).toBe(0);
      expect(state.prices[PAID]![s.id]).toBeGreaterThan(0);
    }
    // asked again, it writes nothing
    const again = await readyEpisodeScene(
      form({ episodeId: episodeOf(after).id, sceneId: after.scenes[0]!.id, weather: "Storm", last: "1" }),
    );
    expect(again).toEqual({ ok: true, message: "0" });
    expect(await load()).toEqual(after);
  });

  it("refuses a Scene that is not this Episode's", async () => {
    const data = await load();
    const r = await readyEpisodeScene(
      form({ episodeId: episodeOf(data).id, sceneId: "00000000-0000-4000-8000-000000000000" }),
    );
    expect(r).toEqual({ ok: false, error: "Choose one of this episode's scenes." });
    expect(await readyEpisodeScene(form({ episodeId: "nope", sceneId: data.scenes[0]!.id }))).toMatchObject({
      ok: false,
      error: "Choose one of this project's Episodes.",
    });
    expect(await load()).toEqual(data);
  });
});

describe("making the pictures", () => {
  it("draws nothing for a Shot that still lacks details, and says which and why", async () => {
    const data = await load();
    const r = await make(FREE, [byCode(data, "1A").id, byCode(data, "1B").id]);
    expect(r.ok).toBe(true);
    expect([r.started, r.waiting]).toEqual([[], []]);
    expect(r.skipped.map((x) => x.why)).toEqual([
      "1A: Camera specified (framing, size, movement): Missing movement",
      "1B: Camera specified (framing, size, movement): Missing movement",
    ]);
    expect(r.message).toMatch(/^Not started: 1A: Camera specified/);
    expect(pictures(await load())).toEqual([]);
    expect(await make(FREE, [])).toMatchObject({
      ok: false,
      error: "Choose which shots to make a picture of.",
    });
    expect(await make("nope/none", [byCode(data, "1A").id])).toMatchObject({
      ok: false,
      error: "Choose an engine for the pictures.",
    });
  });

  it("one press: the free slots start, the rest wait on the server; the worker draws each once and it is put to use", async () => {
    await getReady();
    const all = (await load()).shots.map((s) => s.id);
    const r = await make(FREE, all);
    expect(r.started).toHaveLength(3);
    expect(r.waiting).toHaveLength(11);
    expect(r.skipped).toEqual([]);
    expect(r.message).toBe(
      "Making 3 pictures. 11 more wait on the server for a free slot (the page can be closed).",
    );
    expect(r.told).toBe(true);
    const { state } = await page();
    // what waits takes no slot, and is shown as waiting its turn
    expect(state.activeInProject).toBe(3);
    const making = shotsOf(state).filter((s) => s.making && !s.making.waiting);
    expect(making.map((s) => s.id).sort()).toEqual([...r.started].sort());
    expect(making[0]!.making).toMatchObject({ status: "queued", engine: FREE, waiting: false });
    expect(
      shotsOf(state)
        .filter((s) => s.making?.waiting)
        .map((s) => s.id)
        .sort(),
    ).toEqual([...r.waiting].sort());

    // asked again: every Shot is on its way already, so nothing is sent twice
    const again = await make(FREE, all);
    expect([again.started, again.waiting, again.skipped]).toEqual([[], [], []]);
    expect(again.message).toBe("Nothing left to make.");

    // the worker alone (no page, no further request) draws the rest, never more than the slots at once
    const pid = (await load()).project.id;
    for (let round = 0; round < 20; round++) {
      await work(1);
      expect((await repo.generation.listActiveProjectJobs(pid)).length).toBeLessThanOrEqual(3);
      if (!(await repo.generation.listActiveProjectJobs(pid, { withWaiting: true })).length) break;
    }
    await work();
    const done = await page();
    const shots = shotsOf(done.state);
    expect(shots.every((s) => s.picture?.url && !s.making && !s.outdated && !s.failed && !s.unused)).toBe(
      true,
    );
    for (const s of shots) expect(s.picture!.url).toMatch(/^\/api\/assets\/.+\/preview$/);
    // one try per Shot, each its own one-picture set, and each the Shot's chosen picture
    const data = done.data;
    const made = pictures(data);
    expect(made).toHaveLength(14);
    expect(new Set(made.map((a) => a.shotId)).size).toBe(14);
    expect(made.every((a) => a.status === "succeeded" && a.model === "mock-image-1")).toBe(true);
    expect(data.productionFrameSelections).toHaveLength(14);
    for (const f of data.productionFrames ?? []) {
      expect(f.source).toBe("generation_output");
      expect(made.find((a) => a.id === f.sourceGenerationAttemptId)!.shotId).toBe(f.shotId);
    }
    // nothing left to price or to make
    expect(Object.keys(done.state.prices[FREE]!)).toEqual([]);
    const none = await make(FREE, all);
    expect([none.started, none.waiting, none.skipped, none.message]).toEqual([
      [],
      [],
      [],
      "Nothing left to make.",
    ]);
    // the Shots themselves were not touched by making their pictures
    expect((await load()).shots).toEqual(data.shots);
  });

  it("a slot taken at the last second puts the Shot on the waiting list instead of failing it", async () => {
    await getReady();
    const data = await load();
    const [a, b, c, d] = data.shots.map((s) => s.id);
    expect((await make(FREE, [a!, b!, c!])).started).toHaveLength(3);
    // the server believed a slot was free
    vi.spyOn(repo.generation, "listActiveProjectJobs").mockResolvedValueOnce([]);
    const r = await make(FREE, [d!, data.shots[4]!.id]);
    expect([r.started, r.waiting, r.skipped]).toEqual([[], [d, data.shots[4]!.id], []]);
    // each waits on the server: one try, not yet started
    expect(
      pictures(await load())
        .filter((x) => x.shotId === d)
        .map((x) => x.status),
    ).toEqual(["queued"]);
    for (let i = 0; i < 6; i++) await work();
    const made = pictures(await load()).filter((x) => r.waiting.includes(x.shotId!));
    expect(made.map((x) => x.status)).toEqual(["succeeded", "succeeded"]);
  });

  it("too many starts in a minute also wait their turn", async () => {
    await getReady();
    world.env.PRISM_STUDIO_GENERATION_MAX_SUBMITS_PER_MINUTE = "2";
    try {
      const ids = (await load()).shots.slice(0, 3).map((s) => s.id);
      const r = await make(FREE, ids);
      expect([r.started.length, r.waiting.length, r.skipped]).toEqual([2, 1, []]);
    } finally {
      world.env.PRISM_STUDIO_GENERATION_MAX_SUBMITS_PER_MINUTE = "200";
    }
  });

  it("a paid engine starts only for the total the creator confirmed", async () => {
    await getReady();
    const { data, state } = await page();
    const ids = shotsOf(state).map((s) => s.id);
    const total = ids.reduce((s, id) => s + state.prices[PAID]![id]!, 0);
    expect(total).toBeGreaterThan(0);
    // exactly what a one-picture set of the Shot's own page is checked against
    const one = planCandidateSet({
      data,
      shotId: ids[0]!,
      registry: createRegistry(world.env, readGenerationConfig(world.env)),
      config: readGenerationConfig(world.env),
      selections: [{ provider: "openai-image", modelId: "gpt-image-2.5-flare" }],
      outcomes: [],
      purpose: "production_frame",
    });
    expect(one.spend.totalUsd).toBe(state.prices[PAID]![ids[0]!]);

    // the price shown is each picture's own price (three times its cost, in whole cents), added up
    const price = `$${ids.reduce((s, id) => s + userPrice(state.prices[PAID]![id]!)!, 0).toFixed(2)}`;
    const unconfirmed = await make(PAID, ids);
    expect(unconfirmed).toMatchObject({
      ok: false,
      error: `The price is now ${price}. Reload the page to see it, then confirm again. Nothing was started.`,
    });
    expect(await make(PAID, ids, total - 0.01)).toMatchObject({ ok: false });
    expect(pictures(await load())).toEqual([]);

    const r = await make(PAID, ids, total);
    expect([r.started.length, r.waiting.length, r.skipped]).toEqual([3, 11, []]);
    // every one is created now, at its confirmed price; 11 of them wait on the server (not charged before they start)
    const queued = pictures(await load());
    expect(queued.map((a) => [a.provider, a.model, a.status])).toEqual(
      Array.from({ length: 14 }, () => ["openai-image", "gpt-image-2.5-flare", "queued"]),
    );
    const pid = (await load()).project.id;
    expect(await repo.generation.listActiveProjectJobs(pid)).toHaveLength(3);
    expect(
      (await repo.generation.listActiveProjectJobs(pid, { withWaiting: true })).filter(
        (j) => j.waitingForSlot,
      ),
    ).toHaveLength(11);
  });
});

describe("a finished picture becomes its Shot's picture", () => {
  /** Pictures made on the Shot's own page, as its "Generate Production Frame" makes them. */
  const onTheShot = async (shotId: string, count: number) => {
    const data = await load();
    const out = await submitCandidateSet({
      data,
      shotId,
      registry: createRegistry(world.env, readGenerationConfig(world.env)),
      config: readGenerationConfig(world.env),
      generation: repo.generation,
      candidates: repo.candidates,
      selections: Array.from({ length: count }, () => ({ provider: "mock", modelId: "mock-image-1" })),
      acknowledgeAll: true,
      confirmedTotalUsd: null,
      title: "Production Frame candidate",
      purpose: "A still candidate for this Shot's Production Frame.",
      userId: null,
      projectRevision: null,
      generationPurpose: "production_frame",
    });
    expect(out.submitted).toBe(count);
    await work();
  };

  it("only one made by this step: a picture the creator made on the Shot stays theirs to choose, and is not drawn again here", async () => {
    await getReady();
    const data = await load();
    const [here, one, two] = [byCode(data, "1A").id, byCode(data, "1B").id, byCode(data, "1C").id];
    expect((await make(FREE, [here])).started).toEqual([here]);
    await work();
    await onTheShot(one, 1);
    await onTheShot(two, 2);
    const { data: shown, state } = await page();
    const rows = shotsOf(state);
    expect(rows.find((s) => s.id === here)).toMatchObject({
      picture: { url: expect.any(String) },
      unused: null,
      settle: false,
    });
    expect(shown.productionFrameSelections!.map((s) => s.shotId)).toEqual([here]);
    expect(rows.find((s) => s.id === one)).toMatchObject({
      picture: null,
      unused: "A picture is ready: open the shot to use it.",
      settle: true,
    });
    expect(rows.find((s) => s.id === two)).toMatchObject({
      picture: null,
      unused: "2 pictures are ready: open the shot and choose one.",
      settle: true,
    });
    expect(state.prices[FREE]![one]).toBeUndefined();
    expect(state.prices[FREE]![two]).toBeUndefined();
    const r = await make(FREE, [here, one, two]);
    expect([r.started, r.waiting, r.skipped]).toEqual([[], [], []]);
    expect(pictures(await load())).toHaveLength(4);
    // looking again changes nothing
    expect((await page()).data.productionFrameSelections).toEqual(shown.productionFrameSelections);
  });

  it("never when the Shot changed after it was made: the Shot is simply drawn again", async () => {
    await getReady();
    const data = await load();
    const shot = byCode(data, "1A");
    expect((await make(FREE, [shot.id])).started).toEqual([shot.id]);
    await work();
    // the creator changes the camera before the Shots page is opened again
    await repo.upsert(data.project.id, "shots", {
      ...byCode(await load(), "1A"),
      composition: { ...byCode(await load(), "1A").composition, movement: "Slow push-in" },
      updatedAt: new Date().toISOString(),
    });
    const { data: shown, state } = await page();
    expect(shown.productionFrameSelections).toEqual([]);
    const row = shotsOf(state).find((s) => s.id === shot.id)!;
    expect(row).toMatchObject({
      picture: null,
      unused: "Its last picture was made before the shot changed, so it is not used.",
      settle: false,
    });
    expect(state.prices[FREE]![shot.id]).toBe(0);
    expect((await make(FREE, [shot.id])).started).toEqual([shot.id]);
    await work();
    expect(shotsOf((await page()).state).find((s) => s.id === shot.id)!.picture).not.toBeNull();
  });

  it("never in place of a picture already chosen, which is shown as out of date once its Shot changes", async () => {
    await getReady();
    const data = await load();
    const shot = byCode(data, "1A");
    expect((await make(FREE, [shot.id])).started).toEqual([shot.id]);
    await work();
    const first = (await page()).data.productionFrameSelections!.find((s) => s.shotId === shot.id)!;
    expect(first).toBeDefined();
    // another picture is made on the Shot: the chosen one stays
    await onTheShot(shot.id, 1);
    const { data: later, state } = await page();
    expect(later.productionFrameSelections!.find((s) => s.shotId === shot.id)).toEqual(first);
    expect(shotsOf(state).find((s) => s.id === shot.id)).toMatchObject({ outdated: false, unused: null });
    // and making pictures for every Shot leaves it alone
    expect((await make(FREE, [shot.id])).started).toEqual([]);
    // the Shot changes: its picture is out of date, said as such and not replaced
    await repo.upsert(data.project.id, "shots", {
      ...byCode(later, "1A"),
      continuity: { ...byCode(later, "1A").continuity, weather: "Snow" },
      updatedAt: new Date().toISOString(),
    });
    const changed = await page();
    expect(shotsOf(changed.state).find((s) => s.id === shot.id)).toMatchObject({
      outdated: true,
      picture: { url: expect.any(String) },
    });
    expect(changed.data.productionFrameSelections!.find((s) => s.shotId === shot.id)).toEqual(first);
    expect((await make(FREE, [shot.id])).started).toEqual([]);
  });

  it("a failed try is said, and the Shot can be drawn again", async () => {
    await getReady();
    const data = await load();
    const shot = byCode(data, "1A");
    expect((await make(FREE, [shot.id])).started).toEqual([shot.id]);
    // it is stopped before it is drawn
    const attempt = pictures(await load())[0]!;
    const view = (await repo.generation.getAttemptView(attempt.id))!;
    expect(await repo.generation.requestCancel(view.job!.id, new Date().toISOString())).not.toBeNull();
    const { state } = await page();
    const row = shotsOf(state).find((s) => s.id === shot.id)!;
    expect(row.making).toBeNull();
    expect(row.failed).toBe("The last try did not finish.");
    // which try that was is said too; it was not the engine turning it away
    expect(row).toMatchObject({ failedTry: attempt.id, refused: false });
    expect(state.prices[FREE]![shot.id]).toBe(0);
    expect((await make(FREE, [shot.id])).started).toEqual([shot.id]);
    await work();
    expect(shotsOf((await page()).state).find((s) => s.id === shot.id)).toMatchObject({
      picture: { url: expect.any(String) },
      failed: null,
    });
  });
});

describe("a picture the engine turns away (too many requests in a short time)", () => {
  it("is counted while it waits to try again, and its tile says so", async () => {
    await getReady();
    const shot = byCode(await load(), "1A");
    expect((await page()).state.refusing).toBe(0);
    expect((await make(FREE, [shot.id])).started).toEqual([shot.id]);
    // a picture that only waits to be picked up is not one the engine is turning away
    const queued = (await page()).state;
    expect(shotsOf(queued).find((s) => s.id === shot.id)?.making).toMatchObject({
      status: "queued",
      retrying: null,
    });
    expect(queued.refusing).toBe(0);
    await workTurnedAway(1);
    const { state } = await page();
    const row = shotsOf(state).find((s) => s.id === shot.id)!;
    expect(state.refusing).toBe(1);
    expect(row.making).toMatchObject({ status: "queued", retrying: RETRYING_REFUSED });
    // it has not failed: it is still being made
    expect(row).toMatchObject({ failed: null, failedTry: null, refused: false });
  });

  it("once it gives up it is said as not made and not charged, and is made like any other when asked again", async () => {
    await getReady();
    const shot = byCode(await load(), "1A");
    expect((await make(FREE, [shot.id])).started).toEqual([shot.id]);
    const attempt = pictures(await load())[0]!;
    const tries = readGenerationConfig(world.env).limits.maxJobAttempts;
    await workTurnedAway(tries + 1);
    expect((await repo.generation.getAttemptView(attempt.id))?.job).toMatchObject({
      status: "failed",
      lastErrorCategory: "rate_limit",
      attemptCount: tries,
    });
    const { state } = await page();
    const row = shotsOf(state).find((s) => s.id === shot.id)!;
    expect(row).toMatchObject({
      making: null,
      picture: null,
      failed: REFUSED_PICTURE,
      failedTry: attempt.id,
      refused: true,
    });
    // nothing is being turned away any more, and the Shot is priced to be made again
    expect(state.refusing).toBe(0);
    expect(state.prices[FREE]![shot.id]).toBe(0);
    expect((await make(FREE, [shot.id])).started).toEqual([shot.id]);
    await work();
    expect(shotsOf((await page()).state).find((s) => s.id === shot.id)).toMatchObject({
      picture: { url: expect.any(String) },
      failed: null,
      failedTry: null,
      refused: false,
    });
  });
});

describe("the mock provider's simulated rate limit is an engineering fixture", () => {
  it("is off unless asked for, and is never applied where customers are (production, rehearsal)", async () => {
    expect(readGenerationConfig(world.env).mock.refuseFirst).toBe(0);
    expect(readGenerationConfig({ ...world.env, PRISM_STUDIO_MOCK_REFUSE_FIRST: "6" }).mock.refuseFirst).toBe(
      6,
    );
    await getReady();
    for (const [environment, code] of [
      ["production", "1A"],
      ["rehearsal", "1B"],
    ] as const) {
      const shot = byCode(await load(), code);
      expect((await make(FREE, [shot.id])).started, environment).toEqual([shot.id]);
      const attempt = pictures(await load()).at(-1)!;
      await workTurnedAway(3, environment);
      const job = (await repo.generation.getAttemptView(attempt.id))!.job!;
      // whatever became of it there, the engine never turned it away
      expect(job.lastErrorCategory, environment).not.toBe("rate_limit");
      expect(["succeeded", "failed", "cancelled"], environment).toContain(job.status);
      expect((await page()).state.refusing, environment).toBe(0);
    }
  });
});

describe("the pages that show the pictures open whatever happens in this step", () => {
  it("a finished picture that cannot be put to use is left on its Shot, and the project is returned as it was read", async () => {
    await getReady();
    const shot = byCode(await load(), "1A");
    expect((await make(FREE, [shot.id])).started).toEqual([shot.id]);
    await work();
    const read = await load();
    expect(read.productionFrameSelections).toEqual([]);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = vi
      .spyOn(repo.productionFrames, "listForProject")
      .mockRejectedValueOnce(new Error("the database is away"));
    // nothing is thrown at the page: it gets the project exactly as it read it
    expect(await autoUseShotPictures(read, episodeOf(read).id)).toBe(read);
    expect(said).toHaveBeenCalledWith(
      "[episode-frames] finished pictures could not be put to use",
      expect.objectContaining({ err: expect.objectContaining({ message: "the database is away" }) }),
    );
    broken.mockRestore();
    said.mockRestore();
    // and the picture is not lost: the next read puts it to use
    const { data } = await page();
    expect(data.productionFrameSelections!.map((x) => x.shotId)).toEqual([shot.id]);
  });

  it("when the step cannot be worked out the page is told so (null), and the reason is logged", async () => {
    const data = await load();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = vi
      .spyOn(repo.generation, "listActiveProjectJobs")
      .mockRejectedValueOnce(new Error("the queue is away"));
    expect(await episodeFramesStateOrNull(data, episodeOf(data))).toBeNull();
    expect(said).toHaveBeenCalledWith(
      "[episode-frames] the pictures step could not be worked out",
      expect.objectContaining({ err: expect.objectContaining({ message: "the queue is away" }) }),
    );
    broken.mockRestore();
    said.mockRestore();
    // asked again, it is worked out as usual
    expect((await episodeFramesStateOrNull(data, episodeOf(data)))!.scenes).toHaveLength(6);
  });
});

describe("what an engine would draw without a picture of the place", () => {
  /** A picture with a stored file (the seed's are placeholders, which are never sent to an engine). */
  const stored = (data: ProjectData, n: number, purpose: Asset["purpose"]): Asset => ({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    projectId: data.project.id,
    createdBy: null,
    type: "image",
    purpose,
    source: "upload",
    name: `stored ${n}`,
    originalFilename: `stored-${n}.png`,
    storageProvider: "local",
    bucket: null,
    objectPath: `test/stored-${n}.png`,
    mime: "image/png",
    byteSize: 1024,
    checksum: createHash("sha256").update(`stored ${n}`).digest("hex"),
    width: 1536,
    height: 864,
    durationMs: null,
    frameRate: null,
    sampleRate: null,
    channels: null,
    tags: [],
    notes: "",
    metadata: {},
    createdAt: data.project.createdAt,
    updatedAt: data.project.createdAt,
  });

  it("is said by engine and by Shot: the place's main picture is kept ahead of the people's other pictures, and is left out only when their essential ones fill the engine", async () => {
    await getReady();
    const data = await load();
    // nothing has a stored picture yet: nothing can be left out
    expect((await page()).state.placeLeftOut[PAID]).toEqual({ limit: 16, takesPlaces: true, shotIds: [] });

    // 3A: one person in the Lobby. She gets 17 pictures; the Lobby and the Restaurant get their main picture
    const lobbyShot = byCode(data, "3A");
    const who = lobbyShot.characters[0]!.characterId;
    const emptyRoom = byCode(data, "4A"); // nobody in frame, in the Restaurant
    expect(emptyRoom.characters).toEqual([]);
    const noPicture = data.shots.find(
      (s) =>
        s.characters.some((c) => c.characterId === who) &&
        s.spatial.locationId !== lobbyShot.spatial.locationId &&
        s.spatial.locationId !== emptyRoom.spatial.locationId,
    )!; // the same person, somewhere that has no picture
    const faces = Array.from({ length: 17 }, (_, i) => stored(data, i + 1, "identity_ref"));
    const places = [stored(data, 101, "location_ref"), stored(data, 102, "location_ref")];
    await repo.upsertMany(data.project.id, "assets", [...faces, ...places]);
    await repo.upsertMany(
      data.project.id,
      "identityRefs",
      faces.map((a, i) => ({
        id: `00000000-0000-4000-9000-${String(i + 1).padStart(12, "0")}`,
        characterId: who,
        slot: "additional" as const,
        assetId: a.id,
        label: `angle ${i + 1}`,
        metadata: {},
        locked: true,
      })),
    );
    for (const [i, shot] of [lobbyShot, emptyRoom].entries()) {
      const location = data.locations.find((l) => l.id === shot.spatial.locationId)!;
      await repo.upsert(data.project.id, "locations", {
        ...location,
        visualBible: { canonicalAssetId: places[i]!.id, entries: [] },
      });
    }
    const planFor = (now: ProjectData, provider: string, modelId: string) =>
      planCandidateSet({
        data: now,
        shotId: lobbyShot.id,
        registry: createRegistry(world.env, readGenerationConfig(world.env)),
        config: readGenerationConfig(world.env),
        selections: [{ provider, modelId }],
        outcomes: [],
        purpose: "production_frame",
      }).items[0]!;

    // her 17 pictures and the Lobby's are 18, the engine takes 16: the Lobby's main picture is kept, and two of her
    // other pictures are the ones left out (and named)
    const first = await page();
    expect(first.state.placeLeftOut[PAID]).toEqual({ limit: 16, takesPlaces: true, shotIds: [] });
    const sixteen = planFor(first.data, "openai-image", "gpt-image-2.5-flare");
    const sent = sixteen.evaluation.compatibility!.used.references;
    expect(sent.map((r) => r.role)).toEqual([...Array.from({ length: 15 }, () => "identity"), "location"]);
    expect(sent.at(-1)!.assetId).toBe(places[0]!.id);
    expect(sent.slice(0, 15).map((r) => r.assetId)).toEqual(faces.slice(0, 15).map((a) => a.id));
    const trimmed = sixteen.ignored.find((f) => f.id === "references.optional_trimmed")!;
    expect(trimmed.label).toBe("2 optional references not sent");
    expect(trimmed.impact).not.toContain("canonical location");
    expect(first.state.prices[PAID]![lobbyShot.id]).toBeGreaterThan(first.state.prices[PAID]![emptyRoom.id]!);

    // an engine that takes 2 pictures, and she has an outfit picture too: her two essential pictures fill it, so the
    // Lobby's is left out. That is said for that engine and that Shot, and it is not a refusal
    const outfit = stored(data, 201, "look_ref");
    await repo.upsert(data.project.id, "assets", outfit);
    const look = (await load()).looks.find((l) => l.id === lobbyShot.characters[0]!.lookId)!;
    await repo.upsert(data.project.id, "looks", { ...look, referenceAssetIds: [outfit.id] });
    const { data: now, state } = await page();
    const LITE = "mock/mock-image-lite";
    expect(state.engines.map((e) => e.value)).toContain(LITE);
    const left = state.placeLeftOut[LITE]!;
    expect(left).toMatchObject({ limit: 2, takesPlaces: true });
    expect(left.shotIds).toContain(lobbyShot.id);
    expect(state.prices[LITE]![lobbyShot.id]).toBe(0);
    const two = planFor(now, "mock", "mock-image-lite");
    expect(two.blockers).toEqual([]);
    expect(two.evaluation.compatibility!.used.references.map((r) => [r.role, r.assetId])).toEqual([
      ["identity", faces[0]!.id],
      ["character_look", outfit.id],
    ]);
    expect(two.ignored.find((f) => f.id === "references.optional_trimmed")!.impact).toContain(
      "canonical location",
    );
    // with nobody in frame there is room for the Restaurant's picture
    expect(left.shotIds).not.toContain(emptyRoom.id);
    // and where the place has no picture, none is left out
    expect(left.shotIds).not.toContain(noPicture.id);
    // the engines with room for it are sent it: nothing is said for them
    expect(state.placeLeftOut[PAID]!.shotIds).toEqual([]);
    expect(state.placeLeftOut[FREE]!.shotIds).toEqual([]);
  });
});

describe("the repository's refusal keeps its reason", () => {
  it("a submission refused for a busy project is reported with its code", async () => {
    await getReady();
    const data = await load();
    const config = { ...readGenerationConfig(world.env) };
    config.limits = { ...config.limits, maxActivePerProject: 1 };
    const submit = (shotId: string) =>
      submitCandidateSet({
        data,
        shotId,
        registry: createRegistry(world.env, config),
        config,
        generation: repo.generation,
        candidates: repo.candidates,
        selections: [{ provider: "mock", modelId: "mock-image-1" }],
        acknowledgeAll: true,
        confirmedTotalUsd: null,
        title: "",
        purpose: "",
        userId: null,
        projectRevision: null,
        generationPurpose: "production_frame",
      });
    expect((await submit(data.shots[0]!.id)).submitted).toBe(1);
    const refused = await submit(data.shots[1]!.id);
    expect(refused.submitted).toBe(0);
    expect(refused.failed).toEqual([
      expect.objectContaining({ code: "project_busy", error: expect.stringMatching(/already has 1 active/) }),
    ]);
    expect(new GenerationSubmitError("throttled", "x").code).toBe("throttled");
  });
});

describe("someone in the Shots has no outfit: one press puts the right person there", () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  /**
   * The dinner's "Waiter" (no Look at all) is put in 4B and 4C as a shot plan does. Waiter Kenji has an open Look and
   * speaks in scene 6, in the same restaurant; Waiter Abe has no Look either.
   */
  async function dinner() {
    const data = await load();
    const person = (n: number, name: string): Character => ({
      ...data.characters[0]!,
      id: id(n),
      name,
      role: "",
      continuityRules: [],
    });
    const waiter = person(901, "Waiter");
    const kenji = person(902, "Waiter Kenji");
    const abe = person(903, "Waiter Abe");
    for (const c of [waiter, kenji, abe]) await repo.upsert(data.project.id, "characters", c);
    await repo.upsert(data.project.id, "looks", {
      ...data.looks[0]!,
      id: id(911),
      characterId: kenji.id,
      name: "Service uniform",
      referenceAssetIds: [],
      locked: false,
    });
    await repo.upsert(data.project.id, "dialogueLines", {
      ...data.dialogueLines[0]!,
      id: id(921),
      sceneId: data.scenes.find((s) => s.sceneNumber === "6")!.id,
      characterId: kenji.id,
      speakerLabel: "WAITER KENJI",
    });
    for (const code of ["4B", "4C"]) {
      const s = byCode(data, code);
      const characters = [...s.characters, { ...s.characters[0]!, characterId: waiter.id, lookId: null }];
      await repo.upsert(data.project.id, "shots", {
        ...s,
        characters,
        continuity: { ...s.continuity, characterCount: characters.length },
      });
    }
    return { waiter, kenji, abe };
  }
  const swap = async (fields: Record<string, string>) =>
    swapShotPerson(form({ episodeId: episodeOf(await load()).id, ...fields }));
  const castOf = (data: ProjectData, code: string) =>
    byCode(data, code).characters.map(
      (c) =>
        `${data.characters.find((x) => x.id === c.characterId)!.name}:${
          data.looks.find((l) => l.id === c.lookId)?.name ?? "-"
        }`,
    );

  it("the step says who it is, who it probably is and what a press would do, before anything is changed", async () => {
    const { waiter, kenji } = await dinner();
    const before = await load();
    const { state } = await page();
    const blocked = shotsOf(state).filter((s) => s.blockers.length);
    expect(blocked.map((s) => [s.code, s.blockers])).toEqual([
      ["4B", ["Waiter has no outfit (look) yet"]],
      ["4C", ["Waiter has no outfit (look) yet"]],
    ]);
    expect(state.outfitFixes).toEqual([
      {
        characterId: waiter.id,
        name: "Waiter",
        shots: [
          { id: byCode(before, "4B").id, code: "4B" },
          { id: byCode(before, "4C").id, code: "4C" },
        ],
        alone: 0,
        lines: 0,
        // Waiter Abe has no Look either and is not offered; everyone offered comes with what they would wear
        choices: [
          { id: kenji.id, name: "Waiter Kenji", wears: "Service uniform", locks: true, already: 0 },
          expect.objectContaining({ name: "Yumeko", wears: "Episode 1 — Formal Black", locks: false }),
          expect.objectContaining({ name: "Takumi", wears: "Episode 1 — Navy Dinner Suit" }),
          expect.objectContaining({ name: "Sean", wears: "Episode 1 — Charcoal Suit", locks: false }),
        ],
        suggested: { id: kenji.id, why: "Waiter Kenji speaks in other scenes at Sky-View Restaurant" },
      },
    ]);
    // nothing was written by looking
    expect(await load()).toEqual(before);
  });

  it("puts the one chosen in those Shots, locks the outfit they wear there, and the Shots are then drawn like any other", async () => {
    const { waiter, kenji } = await dinner();
    await getReady();
    const before = await load();
    // the details step wrote who is in frame, naming the stand-in
    expect(byCode(before, "4C").spatial.subjectBlocking).toBe(
      "Yumeko and Waiter in frame, placed as the framing describes.",
    );
    expect((await page()).state.outfitFixes.map((f) => [f.name, f.shots.length])).toEqual([["Waiter", 2]]);

    expect(await swap({ characterId: waiter.id, replacementId: kenji.id })).toEqual({
      ok: true,
      message: "Waiter Kenji is now in 4B and 4C instead of Waiter.",
    });
    const after = await load();
    expect(castOf(after, "4B")).toEqual([
      "Takumi:Episode 1 — Navy Dinner Suit",
      "Waiter Kenji:Service uniform",
    ]);
    expect(castOf(after, "4C")).toEqual(["Yumeko:Episode 1 — Formal Black", "Waiter Kenji:Service uniform"]);
    expect(byCode(after, "4C").spatial.subjectBlocking).toBe(
      "Yumeko and Waiter Kenji in frame, placed as the framing describes.",
    );
    expect(after.looks.find((l) => l.name === "Service uniform")!.locked).toBe(true);
    // written like any other Shot edit: the two Shots' clocks move, and nothing else in the project changed
    const changed = new Set(["4B", "4C"]);
    for (const s of after.shots) {
      const was = before.shots.find((x) => x.id === s.id)!;
      if (changed.has(s.shotCode)) expect(s.updatedAt > was.updatedAt).toBe(true);
      else expect(s).toEqual(was);
    }
    const sameBut = (d: ProjectData) => ({
      ...d,
      shots: null,
      looks: d.looks.map((l) => ({ ...l, locked: true })),
    });
    expect(sameBut(after)).toEqual(sameBut(before));

    // nothing is left to fix or to fill in: both are priced and can be made
    const { state } = await page();
    expect(state.outfitFixes).toEqual([]);
    expect(state.details.sceneIds).toEqual([]);
    const rows = shotsOf(state).filter((s) => changed.has(s.code));
    expect(rows.map((s) => [s.code, s.blockers, s.needsDetails])).toEqual([
      ["4B", [], false],
      ["4C", [], false],
    ]);
    for (const s of rows) expect(state.prices[PAID]![s.id]).toBeGreaterThan(0);
    const r = await make(
      FREE,
      rows.map((s) => s.id),
    );
    expect(r.started).toHaveLength(2);
    await work();
    const done = shotsOf((await page()).state).filter((s) => changed.has(s.code));
    expect(done.map((s) => [s.code, !!s.picture, s.outdated])).toEqual([
      ["4B", true, false],
      ["4C", true, false],
    ]);
    // asked again, there is nobody left to change, and nothing is written
    const settled = await load();
    expect(await swap({ characterId: waiter.id, replacementId: kenji.id })).toEqual({
      ok: false,
      error: "Nobody in these shots is missing an outfit any more. Reload the page.",
    });
    expect(await load()).toEqual(settled);
  });

  it("takes the person out of those Shots when nobody is to stand there", async () => {
    const { waiter } = await dinner();
    await getReady();
    expect(await swap({ characterId: waiter.id, takeOut: "1" })).toEqual({
      ok: true,
      message: "Waiter is no longer in 4B and 4C.",
    });
    const after = await load();
    expect(castOf(after, "4B")).toEqual(["Takumi:Episode 1 — Navy Dinner Suit"]);
    expect(castOf(after, "4C")).toEqual(["Yumeko:Episode 1 — Formal Black"]);
    expect(byCode(after, "4C").spatial.subjectBlocking).toBe(
      "Yumeko in frame, placed as the framing describes.",
    );
    expect(["4B", "4C"].map((c) => byCode(after, c).continuity.characterCount)).toEqual([1, 1]);
    // the Waiter's own Character is untouched: only who is in the Shots changed
    expect(after.characters.find((c) => c.id === waiter.id)).toBeDefined();
    const { state } = await page();
    expect(state.outfitFixes).toEqual([]);
    expect(shotsOf(state).flatMap((s) => s.blockers)).toEqual([]);
  });

  it("refuses what cannot be done and writes nothing", async () => {
    const { waiter, kenji, abe } = await dinner();
    await getReady();
    const before = await load();
    expect(await swap({ characterId: waiter.id })).toEqual({
      ok: false,
      error: "Choose who is in these shots instead.",
    });
    expect(await swap({ characterId: waiter.id, replacementId: abe.id })).toEqual({
      ok: false,
      error: "Waiter Abe has no outfit (look) either: give them one on Looks first, or choose someone else.",
    });
    expect(await swap({ characterId: waiter.id, replacementId: id(999) })).toEqual({
      ok: false,
      error: "Choose one of this project's characters.",
    });
    expect(await swap({ characterId: kenji.id, takeOut: "1" })).toEqual({
      ok: false,
      error: "Nobody in these shots is missing an outfit any more. Reload the page.",
    });
    expect(
      await swapShotPerson(form({ episodeId: "nope", characterId: waiter.id, replacementId: kenji.id })),
    ).toEqual({ ok: false, error: "Choose one of this project's Episodes." });
    expect(await load()).toEqual(before);
  });

  it("leaves a Shot whose picture is being made, and a locked Shot, as they are", async () => {
    const { waiter, kenji } = await dinner();
    await getReady();
    let data = await load();
    // 6A's picture is started, then the Waiter is added to it; 4C is locked
    expect((await make(FREE, [byCode(data, "6A").id])).started).toHaveLength(1);
    data = await load();
    const a = byCode(data, "6A");
    const characters = [...a.characters, { ...a.characters[0]!, characterId: waiter.id, lookId: null }];
    await repo.upsert(data.project.id, "shots", {
      ...a,
      characters,
      continuity: { ...a.continuity, characterCount: characters.length },
    });
    await repo.upsert(data.project.id, "shots", { ...byCode(data, "4C"), status: "locked" });
    const { state } = await page();
    expect(state.outfitFixes.map((f) => [f.name, f.shots.map((s) => s.code)])).toEqual([["Waiter", ["4B"]]]);

    const before = await load();
    expect(await swap({ characterId: waiter.id, replacementId: kenji.id })).toEqual({
      ok: true,
      message: "Waiter Kenji is now in 4B instead of Waiter. 4C is locked and was left as it is.",
    });
    const after = await load();
    expect(castOf(after, "4B").at(-1)).toBe("Waiter Kenji:Service uniform");
    expect(byCode(after, "4C")).toEqual(byCode(before, "4C"));
    expect(byCode(after, "6A")).toEqual(byCode(before, "6A"));
  });
});

describe("a part that looks to be on the wrong side: found before its pictures are made, settled Scene by Scene", () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  /**
   * A "Driver" described as Sean's, dressed, in two Shots of scene 2 (Yumeko's arrival: Sean is not in it) and in 6A
   * (where Sean is). Hana Mori, described as Yumeko's driver, speaks in scene 2.
   */
  async function arrival() {
    const data = await load();
    const person = (n: number, name: string, extra: Partial<Character>): Character => ({
      ...data.characters[0]!,
      id: id(n),
      name,
      continuityRules: [],
      ...extra,
    });
    const driver = person(951, "Driver", { role: "Supporting — Sean’s driver" });
    const hana = person(952, "Hana Mori", { role: "Yumeko’s driver and confidante", partSize: "supporting" });
    for (const c of [driver, hana]) await repo.upsert(data.project.id, "characters", c);
    const look = (n: number, c: Character, name: string, locked: boolean) => ({
      ...data.looks[0]!,
      id: id(n),
      characterId: c.id,
      name,
      referenceAssetIds: [],
      locked,
    });
    const livery = look(961, driver, "Chauffeur uniform", true);
    await repo.upsert(data.project.id, "looks", livery);
    await repo.upsert(data.project.id, "looks", look(962, hana, "Grey suit", false));
    await repo.upsert(data.project.id, "dialogueLines", {
      ...data.dialogueLines[0]!,
      id: id(971),
      sceneId: data.scenes.find((s) => s.sceneNumber === "2")!.id,
      characterId: hana.id,
      speakerLabel: "HANA MORI",
    });
    for (const code of ["2A", "2C", "6A"]) {
      const s = byCode(data, code);
      const characters = [
        ...s.characters,
        {
          characterId: driver.id,
          lookId: livery.id,
          performanceNotes: "",
          expression: "",
          posture: "",
          gestures: "",
          physicalInteractions: "",
        },
      ];
      await repo.upsert(data.project.id, "shots", {
        ...s,
        characters,
        continuity: { ...s.continuity, characterCount: characters.length },
      });
    }
    return { driver, hana };
  }
  const swap = async (fields: Record<string, string>) =>
    swapShotPerson(form({ episodeId: episodeOf(await load()).id, ...fields }));
  const castOf = (data: ProjectData, code: string) =>
    byCode(data, code).characters.map((c) => data.characters.find((x) => x.id === c.characterId)!.name);

  it("says which part, in which Scene and why, with who it probably is; the Shots can still be drawn", async () => {
    const { driver, hana } = await arrival();
    await getReady();
    const before = await load();
    const { state } = await page();
    expect(state.outfitFixes).toEqual([]);
    expect(shotsOf(state).flatMap((s) => s.blockers)).toEqual([]);
    const scene = before.scenes.find((s) => s.sceneNumber === "2")!;
    expect(state.castChecks).toEqual([
      {
        key: `${driver.id}:${scene.id}`,
        characterId: driver.id,
        name: "Driver",
        scene: { id: scene.id, number: "2", heading: scene.slugline },
        reason:
          "Driver is described as “Supporting — Sean’s driver”, but Sean is not in scene 2: it is Yumeko’s scene.",
        wearsNow: ["Chauffeur uniform"],
        shots: [
          { id: byCode(before, "2A").id, code: "2A" },
          { id: byCode(before, "2C").id, code: "2C" },
        ],
        alone: 2,
        lines: 0,
        choices: expect.arrayContaining([
          { id: hana.id, name: "Hana Mori", wears: "Grey suit", locks: true, already: 0 },
        ]),
        suggested: { id: hana.id, why: "Hana Mori speaks in scene 2" },
      },
    ]);
    expect(state.castChecks[0]!.choices[0]!.name).toBe("Hana Mori");
    // each choice is planned for this Scene's Shots only: Sean is beside the Driver in 6A, which is not counted here
    expect(state.castChecks[0]!.choices.find((c) => c.name === "Sean")).toMatchObject({ already: 0 });
    // both Shots are priced like any other: nothing holds them back
    for (const s of state.castChecks[0]!.shots) expect(state.prices[FREE]![s.id]).toBe(0);
    expect(await load()).toEqual(before);
  });

  it("one press changes that Scene's Shots only, and the part stays where it belongs", async () => {
    const { driver, hana } = await arrival();
    await getReady();
    const before = await load();
    const shotIds = ["2A", "2C"].map((c) => byCode(before, c).id).join(",");
    expect(await swap({ characterId: driver.id, replacementId: hana.id, shotIds })).toEqual({
      ok: true,
      message: "Hana Mori is now in 2A and 2C instead of Driver.",
    });
    const after = await load();
    expect(castOf(after, "2A")).toEqual(["Hana Mori"]);
    expect(castOf(after, "2C")).toEqual(["Hana Mori"]);
    expect(castOf(after, "6A")).toContain("Driver");
    expect(after.looks.find((l) => l.name === "Grey suit")!.locked).toBe(true);
    for (const s of after.shots)
      if (!["2A", "2C"].includes(s.shotCode)) expect(s).toEqual(before.shots.find((x) => x.id === s.id));
    const { state } = await page();
    expect(state.castChecks).toEqual([]);
    expect(shotsOf(state).flatMap((s) => s.blockers)).toEqual([]);
    expect(state.details.sceneIds).toEqual([]);

    // asked again for the same Shots: the Driver is no longer in them, and nothing is written
    expect(await swap({ characterId: driver.id, takeOut: "1", shotIds })).toEqual({
      ok: false,
      error: "Driver is no longer in those shots. Reload the page.",
    });
    expect(await load()).toEqual(after);
  });

  it("takes the part out of those Shots; Shots of another Episode or without the part are not touched", async () => {
    const { driver } = await arrival();
    await getReady();
    const before = await load();
    // a Shot the Driver is not in, and an id that is no Shot at all, are named beside the right one
    const shotIds = [byCode(before, "2A").id, byCode(before, "4B").id, id(999)].join(",");
    expect(await swap({ characterId: driver.id, takeOut: "1", shotIds })).toEqual({
      ok: true,
      message: "Driver is no longer in 2A.",
    });
    const after = await load();
    expect(castOf(after, "2A")).toEqual([]);
    expect(byCode(after, "2A").continuity.characterCount).toBe(0);
    for (const code of ["2C", "4B", "6A"]) expect(byCode(after, code)).toEqual(byCode(before, code));
    // the Scene still has the Driver in 2C: it is still shown
    expect((await page()).state.castChecks.map((c) => c.shots.map((s) => s.code))).toEqual([["2C"]]);
  });
});
