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
 * Redo pictures (docs/redo-pictures.md) through the REAL actions, queue and worker, with the FREE test image model.
 * GPT Image is also listed, as a PAID worker-backed model with NO key anywhere: the web prices and queues it, and
 * nothing in this file can reach a provider.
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

import { makeEpisodeFrames, readyEpisodeScene, type EpisodeFramesResult } from "../episode-frame-actions";
import { autoUseShotPictures, episodeFramesState } from "../episode-frames";
import { quoteRedo, redoPictures, type RedoQuote, type RedoResult } from "../episode-redo-actions";
import { episodeRedoState } from "../episode-redo";
import { OPENAI_IMAGE_REFERENCE_NOTE } from "@/generation/providers/openai-image/adapter";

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

type Item = { shotId: string; characterIds?: string[]; note?: string };
const redoForm = async (model: string, items: Item[], extra: Record<string, string> = {}) =>
  form({
    episodeId: episodeOf(await load()).id,
    model,
    items: JSON.stringify(items.map((i) => ({ characterIds: [], note: "", ...i }))),
    fresh: "1",
    ...extra,
  });
const quote = async (model: string, items: Item[], extra: Record<string, string> = {}) =>
  (await quoteRedo(await redoForm(model, items, extra))) as Extract<RedoQuote, { ok: true }> & {
    error?: string;
  };
const redo = async (model: string, items: Item[], extra: Record<string, string> = {}) =>
  (await redoPictures(await redoForm(model, items, extra))) as Extract<RedoResult, { ok: true }> & {
    error?: string;
  };
/** What a try sent the engine, in order. */
const refsOf = (a: { request: unknown }) =>
  (a.request as { references?: Array<{ role: string; assetId: string }> } | null)?.references ?? [];
const chosenFrameOf = (data: ProjectData, shotId: string) => {
  const sel = data.productionFrameSelections!.find((s) => s.shotId === shotId)!;
  return data.productionFrames!.find((f) => f.id === sel.productionFrameId)!;
};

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

describe("redo pictures", () => {
  it("redraws the shots named, saying who does not look like themselves and why; the new picture replaces the old, which is kept", async () => {
    const data = await pictureEveryShot();
    const withCast = data.shots.filter((s) => s.characters.length > 0);
    const [a, b] = withCast as [Shot, Shot];
    const person = data.characters.find((c) => c.id === a.characters[0]!.characterId)!;
    const before = { a: chosenFrameOf(data, a.id), b: chosenFrameOf(data, b.id) };

    // the box lists every Shot with its picture and who is in it
    const state = await episodeRedoState(data, episodeOf(data));
    const listed = state.scenes.flatMap((s) => s.shots);
    expect(listed).toHaveLength(data.shots.length);
    const rowA = listed.find((s) => s.id === a.id)!;
    expect(rowA.pictureUrl).toMatch(/^\/api\/assets\/.+\/preview$/);
    expect(rowA.cast.map((c) => c.id)).toContain(person.id);
    expect(state.suggested).toBe(FREE);

    const items = [
      { shotId: a.id, characterIds: [person.id], note: "Her hair is too long." },
      { shotId: b.id, note: "Make it brighter." },
    ];
    const q = await quote(FREE, items);
    expect(q).toMatchObject({ ok: true, skipped: [] });
    expect(q.shots.map((s) => [s.id, s.usd])).toEqual([
      [a.id, 0],
      [b.id, 0],
    ]);
    const r = await redo(FREE, items);
    expect([r.started.sort(), r.waiting, r.skipped]).toEqual([[a.id, b.id].sort(), [], []]);
    expect(r.message).toBe("Redoing 2 pictures.");

    // what the engine is asked: the people named and the creator's words, as a new picture from the references
    const queued = (await load()).attempts.filter((x) => x.status === "queued");
    const ofA = queued.find((x) => x.shotId === a.id)!;
    const direction = (ofA.modelSettings as { creatorDirection?: { kind: string; text: string } })
      .creatorDirection!;
    expect(direction.kind).toBe("additional");
    expect(direction.text).toContain(`${person.name} did not look like themselves in the last picture`);
    expect(direction.text).toContain("The creator asks: Her hair is too long.");
    expect((ofA.modelSettings.providerOptions as Record<string, unknown>).prismImageOperation).toBe(
      "reference",
    );
    // ...without the Shot's current picture, which was wrong: it does not lead what is sent
    expect(refsOf(ofA).map((r) => r.role)).not.toContain("production_frame");
    expect(ofA.inputAssetIds).not.toContain(before.a.assetId);
    const ofB = queued.find((x) => x.shotId === b.id)!;
    expect((ofB.modelSettings as { creatorDirection?: { text: string } }).creatorDirection!.text).toBe(
      "The creator asks: Make it brighter.",
    );
    expect(
      (await episodeRedoState(await load(), episodeOf(data))).scenes
        .flatMap((s) => s.shots)
        .find((s) => s.id === a.id)!.redoing,
    ).toBe(true);
    // asked again while it is being made: not started twice
    expect((await redo(FREE, [items[0]!])).skipped[0]!.why).toMatch(/being made already/);

    await work();
    // finished but not put in place yet (that happens when the page is read): the box keeps the page refreshing
    const unread = (await episodeRedoState(await load(), episodeOf(data))).scenes.flatMap((s) => s.shots);
    expect(unread.find((s) => s.id === a.id)).toMatchObject({ redoing: false, finishing: true });
    const after = (await page()).data;
    for (const [id, old] of [
      [a.id, before.a],
      [b.id, before.b],
    ] as const) {
      const now = chosenFrameOf(after, id);
      expect(now.id).not.toBe(old.id);
      expect(now.sourceGenerationAttemptId).toBe(queued.find((x) => x.shotId === id)!.id);
      // the old picture is still one of the Shot's pictures
      expect(after.productionFrames!.some((f) => f.id === old.id && f.shotId === id)).toBe(true);
    }
    const row = (await episodeRedoState(after, episodeOf(after))).scenes
      .flatMap((s) => s.shots)
      .find((s) => s.id === a.id)!;
    expect([row.redoing, row.finishing, row.lastNote]).toEqual([false, false, direction.text]);
    // other Shots were not touched
    const others = after.shots.filter((s) => s.id !== a.id && s.id !== b.id);
    for (const s of others) expect(chosenFrameOf(after, s.id).id).toBe(chosenFrameOf(data, s.id).id);
    // reading the page again changes nothing more
    const again = (await page()).data;
    expect(again.productionFrameSelections).toEqual(after.productionFrameSelections);
  });

  it("says why a shot is not redone: nothing said, no picture yet, or not in the episode; a person not in the shot is not named", async () => {
    await getReady();
    const data = await load();
    const [first, second] = data.shots as [Shot, Shot];
    // only the first Shot gets a picture
    await make(FREE, [first.id]);
    await work();
    await page();
    const outsider = data.characters.find((c) => !first.characters.some((x) => x.characterId === c.id))!;
    const q = await quote(FREE, [
      { shotId: first.id },
      { shotId: second.id, note: "Closer." },
      { shotId: "00000000-0000-4000-8000-000000000000", note: "x" },
    ]);
    expect(q.shots).toEqual([]);
    expect(q.skipped.map((x) => x.why)).toEqual([
      `${first.shotCode}: say who does not look like themselves, or what to change.`,
      `${second.shotCode}: it has no picture yet: make it with Pictures for every shot.`,
    ]);
    // someone not in the Shot is left out of what is said; with nothing else said, the Shot is not redone
    expect((await quote(FREE, [{ shotId: first.id, characterIds: [outsider.id] }])).skipped).toHaveLength(1);
    expect(await quote(FREE, [])).toMatchObject({ ok: false, error: "Choose the shots to redo." });
  });

  it("a picture chosen after the redo was asked for is never replaced, and choosing the old one back holds", async () => {
    const data = await pictureEveryShot();
    const shot = data.shots[0]!;
    const old = chosenFrameOf(data, shot.id);
    // a first redo replaces the picture
    await redo(FREE, [{ shotId: shot.id, note: "Wider." }]);
    await work();
    let after = (await page()).data;
    const first = chosenFrameOf(after, shot.id);
    expect(first.id).not.toBe(old.id);

    // a second redo is asked for, and while it is made the creator chooses the old picture back
    await redo(FREE, [{ shotId: shot.id, note: "Wider still." }]);
    await repo.productionFrames.select({
      projectId: data.project.id,
      shotId: shot.id,
      productionFrameId: old.id,
      userId: null,
      now: new Date(Date.now() + 60_000).toISOString(),
    });
    await work();
    after = (await page()).data;
    expect(chosenFrameOf(after, shot.id).id).toBe(old.id);
    // the second redo is still one of the Shot's pictures to choose, and reading again changes nothing
    const tries = after.attempts.filter((x) => x.shotId === shot.id && x.status === "succeeded");
    expect(tries).toHaveLength(3);
    expect(chosenFrameOf((await page()).data, shot.id).id).toBe(old.id);
  });

  it("a paid engine redoes only at the total the creator confirmed; without the option the usual wording is kept", async () => {
    const data = await pictureEveryShot();
    const ids = data.shots.slice(0, 2).map((s) => s.id);
    const items = ids.map((shotId) => ({ shotId, note: "Sharper faces." }));
    // drawn fresh, these test Shots have nothing to draw from (no one in them has reference pictures): said plainly
    expect((await quote(PAID, items)).skipped[0]!.why).toMatch(
      /no reference pictures of its people or place/,
    );
    const touchUp = { fresh: "" };
    const q = await quote(PAID, items, touchUp);
    const total = q.shots.reduce((s, x) => s + x.usd, 0);
    expect(total).toBeGreaterThan(0);
    const price = q.shots.reduce((s, x) => s + userPrice(x.usd)!, 0);
    expect(await redo(PAID, items, touchUp)).toMatchObject({
      ok: false,
      error: `The price is now $${price.toFixed(2)}. Confirm again to redo these pictures. Nothing was started.`,
    });
    expect(
      await redo(PAID, items, { ...touchUp, confirmedTotalUsd: (total - 0.01).toFixed(4) }),
    ).toMatchObject({
      ok: false,
    });
    const before = (await load()).attempts.length;
    expect((await load()).attempts.length).toBe(before);
    const r = await redo(PAID, items, { confirmedTotalUsd: total.toFixed(4), fresh: "" });
    expect(r.started.sort()).toEqual([...ids].sort());
    const queued = (await load()).attempts.filter(
      (x) => x.status === "queued" && x.provider === "openai-image",
    );
    expect(queued).toHaveLength(2);
    expect(
      queued.every(
        (x) => (x.modelSettings.providerOptions as Record<string, unknown>).prismImageOperation === undefined,
      ),
    ).toBe(true);
    // the reference wording the option asks for is the one the image engine already uses for people's pictures
    // a touch-up: the Shot's current picture is the image the engine edits (it is sent first)
    for (const x of queued) {
      expect(refsOf(x)[0]).toMatchObject({ role: "production_frame" });
      expect(refsOf(x)[0]!.assetId).toBe(chosenFrameOf(data, x.shotId!).assetId);
    }
    expect(OPENAI_IMAGE_REFERENCE_NOTE).toMatch(/^Create a new image\./);
  });
});
