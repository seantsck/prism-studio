import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "@/data/memory-repository";
import { projectAreas } from "@/domain/production-checklist";
import {
  lengthLine,
  PREMISE_MAX,
  runtimesLine,
  seasonPlanInstruction,
  titleFromPremise,
  wholeScriptInstruction,
} from "@/domain/series-start";
import { LIMITS, longFormPlan, MAX_LONG_FORM_PARTS, PLAN_BATCH } from "@/domain/story/writing";
import { FakeStoryProvider } from "@/story/providers/fake";
import { createStoryRegistry } from "@/story/registry";
import { StoryWorker } from "@/story/worker";

/**
 * Starting a series (or a film) from a prompt, through the REAL actions, memory repository and Story worker with the
 * FREE test writer: the premise makes the project and its empty Episodes; the season plan, writing one or every
 * Episode (in parts) and Import Story each send exactly what the actions accept, at the price shown (free, or the
 * confirmed paid estimate), and every result is a proposal to review.
 */
vi.hoisted(() => {
  process.env.PRISM_STUDIO_INLINE_WORKER = "0";
  process.env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER = "1";
  process.env.PRISM_STUDIO_STORY_AI_PROVIDERS = "openai";
  // a test server: the free test writer may be offered (a real deployment never offers it; tested below)
  process.env.PRISM_STUDIO_SHOW_TEST_MODELS = "1";
  delete process.env.PRISM_STUDIO_ALLOW_PAID_STORY_AI;
});
const world = vi.hoisted(() => ({
  repo: null as unknown,
  files: new Map<string, Uint8Array>(),
  redirects: [] as string[],
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((to: string) => void world.redirects.push(to)),
  notFound: vi.fn(),
}));
vi.mock("@/server/auth", () => ({ requireUser: async () => ({ kind: "memory", id: "tester" }) }));
vi.mock("@/server/repo", async () => {
  const { UserFacingError } = await import("@/server/action-result");
  return {
    getRepo: async () => world.repo,
    requireProjectFresh: async (slug: string) => {
      const data = await (world.repo as MemoryRepository).loadProject(slug);
      if (!data) throw new UserFacingError("That project no longer exists.");
      return data;
    },
  };
});
vi.mock("@/server/storage", () => {
  const store = {
    name: "local" as const,
    bucket: null,
    put: async (p: string, b: Uint8Array) => void world.files.set(p, new Uint8Array(b)),
    get: async (p: string) => world.files.get(p) ?? null,
  };
  return {
    getUploadStorage: async () => store,
    storageForAsset: async () => store,
    checksum: (b: Uint8Array) => createHash("sha256").update(b).digest("hex"),
  };
});

import { createProject, startFromPremise } from "../actions";
import {
  applyBibleDraft,
  applySeasonPlan,
  draftBible,
  editSeasonPlan,
  planSeason,
  reviewBible,
  saveSeasonPlan,
  setRuntime,
  writeWhole,
} from "../series-actions";
import { BIBLE_AI_FIELDS, parseBibleIdeas } from "@/domain/bible-ai";
import {
  quoteAnalyzeEpisode,
  quoteBible,
  quoteEveryEpisode,
  quoteSeasonPlan,
  quoteWhole,
  quoteWriting,
  recommendedWriter,
  writers,
  WRITING_AI_OFF,
} from "../series-start";
import { analyzeStory } from "../story-actions";

const PREMISE =
  "In Tokyo, a reluctant heiress is told she must marry a stranger to save her family's firm. She has one month to find a way out.";

let repo: MemoryRepository;
let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  repo = new MemoryRepository();
  world.repo = repo;
  world.redirects = [];
  fetchSpy = vi.spyOn(globalThis, "fetch");
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
  delete process.env.PRISM_STUDIO_ALLOW_PAID_STORY_AI;
  process.env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER = "1";
  process.env.PRISM_STUDIO_SHOW_TEST_MODELS = "1";
});

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

async function newSeries(title = "The Arrangement", premise = PREMISE) {
  expect(await createProject(form({ title, premise, defaultLanguage: "ja" }))).toMatchObject({ ok: true });
  const slug = world.redirects.at(-1)!.split("/")[2]!;
  return { slug, data: (await repo.loadProject(slug))! };
}

/** The worker with the free test writer (no network). */
const work = () =>
  new StoryWorker({
    store: repo.story,
    writing: repo.writing,
    registry: createStoryRegistry({ PRISM_STUDIO_STORY_AI_PROVIDERS: "" }, [new FakeStoryProvider()]),
    workerId: "test-worker",
  }).tick(20);

/** The worker with the free test writer, recording every request it sends the writer. */
function recordingWork() {
  const provider = new FakeStoryProvider();
  const sent: Array<Parameters<FakeStoryProvider["write"]>[0]> = [];
  const write = provider.write.bind(provider);
  provider.write = (req) => {
    sent.push(req);
    return write(req);
  };
  const run = () =>
    new StoryWorker({
      store: repo.story,
      writing: repo.writing,
      registry: createStoryRegistry({ PRISM_STUDIO_STORY_AI_PROVIDERS: "" }, [provider]),
      workerId: "test-worker",
    }).tick(20);
  return { sent, run };
}

/** A Bible request answered with one idea per field (as the worker would store it). */
async function answerBible(id: string, detail: (key: string, list: boolean) => string) {
  const claimed = (await repo.writing.claim("w", 60_000, new Date().toISOString()))!;
  expect(claimed.id).toBe(id);
  await repo.writing.complete(id, "w", {
    result: {
      message: "Here is a Bible.",
      alternatives: [],
      ideas: BIBLE_AI_FIELDS.map((f) => ({ title: f.key, detail: detail(f.key, f.list) })),
    },
    usage: { inputTokens: 1, outputTokens: 1 },
    actualUsd: 0,
    providerCalls: 1,
    now: new Date().toISOString(),
  });
}

const newest = async (slug: string, startsWith: string) =>
  (await proposalsOf(slug))
    .filter((p) => p.instruction.startsWith(startsWith))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]!;

async function proposalsOf(slug: string) {
  const data = (await repo.loadProject(slug))!;
  const out = [];
  for (const e of data.episodes)
    for (const s of await repo.writing.listSessions(data.project.id, e.id))
      out.push(
        ...(await repo.writing.listProposals(data.project.id, s.id)).map((p) => ({ ...p, episode: e })),
      );
  return out;
}

describe("starting a series from a prompt", () => {
  it("a series gets the planned number of empty Episodes; a film one screenplay; no premise, none", async () => {
    const { slug, data } = await newSeries();
    expect(world.redirects.at(-1)).toBe(`/projects/${slug}/start`);
    expect(data.bible.premise).toBe(PREMISE);
    expect(data.episodes).toHaveLength(8); // the default
    expect(data.episodes.map((e) => e.slug)).toEqual([
      "ep-1",
      "ep-2",
      "ep-3",
      "ep-4",
      "ep-5",
      "ep-6",
      "ep-7",
      "ep-8",
    ]);
    expect(data.episodes.every((e) => e.scriptText === "")).toBe(true);
    expect(projectAreas(data)[0]!.next).toMatchObject({ href: `/projects/${slug}/start` });

    await createProject(form({ title: "Six", premise: PREMISE, episodeCount: "6" }));
    expect((await repo.loadProject("six"))!.episodes).toHaveLength(6);
    await createProject(form({ title: "Odd", premise: PREMISE, episodeCount: "7" }));
    expect((await repo.loadProject("odd"))!.episodes).toHaveLength(7); // any number from 1 to 50
    await createProject(form({ title: "Feature", premise: PREMISE, projectType: "film" }));
    expect((await repo.loadProject("feature"))!.episodes.map((e) => e.title)).toEqual(["Screenplay"]);
    expect(await createProject(form({ title: "Blank" }))).toMatchObject({ ok: true });
    expect(world.redirects.at(-1)).toBe("/projects/blank");
    expect((await repo.loadProject("blank"))!.episodes).toHaveLength(0);
  });

  it("an existing project can be started from a premise once; a written premise is never overwritten", async () => {
    await createProject(form({ title: "Later" }));
    expect(await startFromPremise(form({ projectSlug: "later", premise: "  " }))).toMatchObject({
      ok: false,
    });
    expect(await startFromPremise(form({ projectSlug: "later", premise: PREMISE }))).toMatchObject({
      ok: true,
    });
    expect(world.redirects.at(-1)).toBe("/projects/later/start");
    const data = (await repo.loadProject("later"))!;
    expect(data.bible.premise).toBe(PREMISE);
    expect(data.episodes.map((e) => e.slug)).toEqual(["ep-1"]);
    expect(await startFromPremise(form({ projectSlug: "later", premise: "something else" }))).toMatchObject({
      ok: false,
      error: "This project already has a premise. Edit it on the Bible page.",
    });
  });

  it("an idea names the series when no title is given (first sentence, or its first six words)", async () => {
    expect(titleFromPremise("Two rival ramen shops go to war. Then love.")).toBe(
      "Two rival ramen shops go to war",
    );
    expect(
      titleFromPremise("A night-shift paramedic keeps getting calls from a number disconnected years ago."),
    ).toBe("A night-shift paramedic keeps getting calls…");
    expect(titleFromPremise("東京の小さなラーメン屋が二つ、跡継ぎ同士の恋で戦争になる。")).toBe(
      "東京の小さなラーメン屋が二つ、跡継ぎ同士の恋で戦争になる",
    );
    expect(await createProject(form({ premise: " ", title: " " }))).toMatchObject({
      ok: false,
      error: "Describe your series, or give it a title.",
    });
  });

  it("the instructions carry the premise, the episode and the language, and always fit the limit", async () => {
    const { data } = await newSeries();
    const plan = seasonPlanInstruction(data, 8);
    expect(plan).toContain("exactly 8 ideas");
    expect(plan).toContain(PREMISE);
    const whole = wholeScriptInstruction(data, {
      ...data.episodes[2]!,
      title: "The Dinner",
      synopsis: "They meet.",
    });
    expect(whole).toContain('episode 3, "The Dinner"');
    expect(whole).toContain("They meet.");
    expect(whole).toContain("(ja)");
    const long = { ...data, bible: { ...data.bible, premise: "x".repeat(PREMISE_MAX * 3) } };
    expect(seasonPlanInstruction(long, 12).length).toBeLessThanOrEqual(LIMITS.instruction);
    expect(wholeScriptInstruction(long, data.episodes[0]!).length).toBeLessThanOrEqual(LIMITS.instruction);
  });

  it("a real deployment never offers the test writer: with none on it says so; a real one is used when on", async () => {
    delete process.env.PRISM_STUDIO_SHOW_TEST_MODELS;
    const { data } = await newSeries();
    expect(writers().some((w) => w.value.startsWith("prism-test/"))).toBe(false);
    expect(recommendedWriter()).toBeNull();
    expect(quoteSeasonPlan(data)).toEqual({ ok: false, reason: WRITING_AI_OFF });
    expect(quoteWriting(data, "all")).toEqual({ ok: false, reason: WRITING_AI_OFF });
    process.env.PRISM_STUDIO_ALLOW_PAID_STORY_AI = "true";
    expect(recommendedWriter()).toMatchObject({ paid: true, value: expect.stringMatching(/^openai\//) });
    expect(quoteWriting(data, "one")).toMatchObject({ ok: true, paid: true });
  });

  it("free: plan the season, use the plan, write every episode; each arrives as its own proposal to review", async () => {
    const { slug } = await newSeries("Night Counter", PREMISE);
    let data = (await repo.loadProject(slug))!;
    const plan = quoteSeasonPlan(data);
    expect(plan).toMatchObject({ ok: true, paid: false, usd: 0 });
    const asked = await planSeason(form({ projectSlug: slug, model: (plan as { model: string }).model }));
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: true });
    await work();
    const [planned] = (await proposalsOf(slug)).filter((p) => p.mode === "brainstorm");
    expect(planned).toMatchObject({ status: "ready" });
    expect(planned!.result!.ideas).toHaveLength(8);
    expect(await applySeasonPlan(form({ projectSlug: slug, proposalId: planned!.id }))).toMatchObject({
      ok: true,
    });
    data = (await repo.loadProject(slug))!;
    expect(data.episodes.every((e) => e.synopsis.trim() && !/^Episode \d+$/.test(e.title))).toBe(true);
    expect(data.episodes.every((e) => e.scriptText === "")).toBe(true); // a plan writes no script

    // write all 8: one request each, written in parts, each a proposal (nothing in any script yet)
    const all = quoteWriting(data, "all");
    expect(all).toMatchObject({ ok: true, paid: false, usd: 0 });
    expect(
      await writeWhole(form({ projectSlug: slug, scope: "all", model: (all as { model: string }).model })),
    ).toEqual({ ok: true });
    expect(world.redirects.at(-1)).toBe(`/projects/${slug}/start`);
    let whole = (await proposalsOf(slug)).filter((p) => p.context.longForm);
    expect(whole).toHaveLength(8);
    expect(
      whole.every((p) => p.status === "queued" && p.mode === "continue" && p.spendAuthorization === "free"),
    ).toBe(true);
    expect(whole[0]!.context.seasonPlan).toHaveLength(8);
    await work();
    whole = (await proposalsOf(slug)).filter((p) => p.context.longForm);
    const plan2 = longFormPlan("series", 32_000);
    for (const p of whole) {
      expect(p.status).toBe("ready");
      expect(p.providerCalls).toBe(plan2.parts); // every part, one answer
      expect(p.result!.alternatives).toHaveLength(1);
      expect(p.result!.alternatives[0]!.text.trim()).not.toBe("");
    }
    expect((await repo.loadProject(slug))!.episodes.every((e) => e.scriptText === "")).toBe(true);
    // nothing left to write once every Episode has a script is a separate state; here nothing was accepted yet
    expect(quoteWriting((await repo.loadProject(slug))!, "all")).toMatchObject({ ok: true });
  });

  it("any set of unwritten episodes can be picked: exactly those are written, each at its own price", async () => {
    const { slug, data } = await newSeries();
    const eps = [...data.episodes].sort((a, b) => a.number - b.number);
    const picked = [eps[1]!.id, eps[4]!.id, eps[6]!.id];
    const q = quoteWriting(data, picked);
    expect(q).toMatchObject({ ok: true, episodes: [{ number: 2 }, { number: 5 }, { number: 7 }] });
    expect(quoteWriting(data, [])).toMatchObject({ ok: false, reason: "Pick at least one episode." });
    expect(await writeWhole(form({ projectSlug: slug, episodeIds: picked.join(",") }))).toEqual({ ok: true });
    const whole = (await proposalsOf(slug)).filter((p) => p.context.longForm);
    expect(whole.map((p) => p.episode.number).sort((a, b) => a - b)).toEqual([2, 5, 7]);
    // an episode of another project is refused (nothing queued)
    expect(await writeWhole(form({ projectSlug: slug, episodeIds: "not-an-episode" }))).toMatchObject({
      ok: false,
      error: "One of the episodes picked is not in this project.",
    });
    expect((await proposalsOf(slug)).filter((p) => p.context.longForm)).toHaveLength(3);
  });

  it("written episodes are in the bulk list too: picked, each is rewritten whole at its length, as a proposal", async () => {
    const { slug, data } = await newSeries();
    const eps = [...data.episodes].sort((a, b) => a.number - b.number);
    const written = { ...eps[0]!, scriptText: "INT. ROOM - DAY\n\nShe waits.", targetMinutes: 20 };
    await repo.upsert(data.project.id, "episodes", written);
    const fresh = (await repo.loadProject(slug))!;
    // every episode is listed: the written one marked as a rewrite, the others to write
    const every = quoteEveryEpisode(fresh);
    expect(every).toMatchObject({ ok: true });
    const list = (every as { episodes: Array<{ number: number; rewrite?: boolean }> }).episodes;
    expect(list).toHaveLength(eps.length);
    expect(list.filter((e) => e.rewrite).map((e) => e.number)).toEqual([1]);
    // picked together: the written one is redrafted (a rewrite of the whole episode), the other written whole
    expect(await writeWhole(form({ projectSlug: slug, episodeIds: `${written.id},${eps[2]!.id}` }))).toEqual({
      ok: true,
    });
    const whole = (await proposalsOf(slug)).filter((p) => p.context.longForm);
    expect(whole.map((p) => [p.episode.number, p.mode]).sort()).toEqual([
      [1, "rewrite"],
      [3, "continue"],
    ]);
    expect(whole.find((p) => p.episode.number === 1)!.context.longForm).toMatchObject({ minutes: 20 });
    // the written script stays until the rewrite is accepted
    expect((await repo.loadProject(slug))!.episodes.find((e) => e.id === written.id)!.scriptText).toBe(
      "INT. ROOM - DAY\n\nShe waits.",
    );
  });

  it("paid: the picked episodes cost the sum of their prices, and less than that is refused", async () => {
    const { slug, data } = await newSeries();
    process.env.PRISM_STUDIO_ALLOW_PAID_STORY_AI = "true";
    delete process.env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER;
    const eps = [...data.episodes].sort((a, b) => a.number - b.number);
    const picked = [eps[0]!.id, eps[3]!.id];
    const q = quoteWriting(data, picked);
    if (!q.ok) throw new Error(q.reason);
    expect(q.usd).toBeCloseTo(
      q.episodes.reduce((s, e) => s + e.usd, 0),
      4,
    );
    const base = { projectSlug: slug, episodeIds: picked.join(","), model: q.model };
    expect(await writeWhole(form({ ...base, confirmedTotalUsd: (q.usd - 0.001).toFixed(4) }))).toMatchObject({
      ok: false,
      error: expect.stringContaining("Confirm that amount"),
    });
    expect(await writeWhole(form({ ...base, confirmedTotalUsd: q.usd.toFixed(4) }))).toEqual({ ok: true });
    const whole = (await proposalsOf(slug)).filter((p) => p.context.longForm);
    expect(whole).toHaveLength(2);
    for (const p of whole) expect(p.spendAuthorization).toBe("confirmed");
  });

  it("a film is written whole (one request, in parts)", async () => {
    await createProject(form({ title: "Feature", premise: PREMISE, projectType: "film" }));
    const data = (await repo.loadProject("feature"))!;
    const q = quoteWriting(data, "all");
    expect(q).toMatchObject({ ok: true, episodes: [{ number: 1, title: "Screenplay" }] });
    expect(await writeWhole(form({ projectSlug: "feature", scope: "all" }))).toEqual({ ok: true });
    await work();
    const [p] = (await proposalsOf("feature")).filter((x) => x.context.longForm);
    expect(p).toMatchObject({ status: "ready", providerCalls: longFormPlan("film", 32_000).parts });
    expect(p!.context.longForm).toEqual(longFormPlan("film", 32_000));
  });

  it("paid: every price shown is the price each request is accepted at; less than shown is refused", async () => {
    const { slug } = await newSeries();
    process.env.PRISM_STUDIO_ALLOW_PAID_STORY_AI = "true";
    delete process.env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER; // only the real (paid) writer is left
    let data = (await repo.loadProject(slug))!;
    const plan = quoteSeasonPlan(data);
    if (!plan.ok) throw new Error(plan.reason);
    expect(plan.paid).toBe(true);
    expect(await planSeason(form({ projectSlug: slug, model: plan.model }))).toMatchObject({
      ok: false,
      error: expect.stringContaining("Confirm that amount"),
    });
    expect(
      await planSeason(
        form({ projectSlug: slug, model: plan.model, confirmedTotalUsd: plan.usd.toFixed(4) }),
      ),
    ).toMatchObject({ ok: true });
    const [queuedPlan] = await proposalsOf(slug);
    expect(queuedPlan).toMatchObject({
      mode: "brainstorm",
      spendAuthorization: "confirmed",
      alternativesRequested: 8,
    });
    expect(queuedPlan!.estimate.usd).toBe(plan.usd);

    // write all: the total is the sum of each episode's own price, and each request is confirmed at its own price
    data = (await repo.loadProject(slug))!;
    const all = quoteWriting(data, "all", plan.model);
    if (!all.ok) throw new Error(all.reason);
    expect(all.episodes).toHaveLength(8);
    expect(all.usd).toBeCloseTo(
      all.episodes.reduce((s, e) => s + e.usd, 0),
      6,
    );
    expect(
      await writeWhole(
        form({
          projectSlug: slug,
          scope: "all",
          model: all.model,
          confirmedTotalUsd: (all.usd - 0.0001).toFixed(4),
        }),
      ),
    ).toMatchObject({ ok: false });
    expect((await proposalsOf(slug)).filter((p) => p.context.longForm)).toHaveLength(0);
    expect(
      await writeWhole(
        form({ projectSlug: slug, scope: "all", model: all.model, confirmedTotalUsd: all.usd.toFixed(4) }),
      ),
    ).toEqual({ ok: true });
    const whole = (await proposalsOf(slug)).filter((p) => p.context.longForm);
    expect(whole).toHaveLength(8);
    for (const p of whole) {
      const own = quoteWhole(data, p.episode, all.model);
      if (!own.ok) throw new Error(own.reason);
      expect(p).toMatchObject({ spendAuthorization: "confirmed", confirmedUsd: own.usd });
      expect(p.estimate.usd).toBe(own.usd);
      expect(p.estimate.usd).toBeLessThanOrEqual(0.25 + 1e-9); // within the per-request limit
    }
    // Analyze is offered once Episode 1 has a script, priced the same way Import Story prices it
    const ep = data.episodes[0]!;
    await repo.upsert(data.project.id, "episodes", {
      ...ep,
      scriptText: "INT. TEA HOUSE - NIGHT\n\nYUMEKO\nOne month.\n",
    });
    const a = quoteAnalyzeEpisode((await repo.loadProject(slug))!.episodes[0]!);
    if (!a.ok) throw new Error(a.reason);
    expect(
      await analyzeStory(
        form({
          projectSlug: slug,
          sourceMode: "episode",
          episodeId: ep.id,
          model: a.model,
          confirmedTotalUsd: a.usd.toFixed(4),
        }),
      ),
    ).toMatchObject({ ok: true });
  });

  it("any episode count from 1 to 500 can be typed (more is 500); anything else falls back to 8", async () => {
    for (const [typed, want] of [
      ["24", 24],
      ["1", 1],
      ["120", 120],
      ["0", 8],
      ["900", 500],
      ["2.5", 8],
      ["abc", 8],
    ] as const) {
      const title = `Count ${typed}`;
      expect(await createProject(form({ title, premise: PREMISE, episodeCount: typed }))).toMatchObject({
        ok: true,
      });
      const slug = world.redirects.at(-1)!.split("/")[2]!;
      expect((await repo.loadProject(slug))!.episodes, typed).toHaveLength(want);
    }
  });

  it("a 24-episode season is planned in one request (past the 10 the database records), then edited and refined", async () => {
    await createProject(form({ title: "Long Season", premise: PREMISE, episodeCount: "24" }));
    const slug = "long-season";
    expect(await planSeason(form({ projectSlug: slug }))).toMatchObject({ ok: true });
    let [plan] = (await proposalsOf(slug)).filter((p) => p.mode === "brainstorm");
    expect(plan).toMatchObject({ status: "queued", alternativesRequested: 10 });
    expect(plan!.context.ideaCount).toBe(24);
    await work();
    [plan] = (await proposalsOf(slug)).filter((p) => p.mode === "brainstorm");
    expect(plan).toMatchObject({ status: "ready" });
    expect(plan!.result!.ideas).toHaveLength(24);
    expect(await applySeasonPlan(form({ projectSlug: slug, proposalId: plan!.id }))).toMatchObject({
      ok: true,
    });
    let data = (await repo.loadProject(slug))!;
    expect(data.episodes.every((e) => e.synopsis.trim())).toBe(true);

    // the creator's own edits: titles and synopses, scripts untouched
    const e3 = [...data.episodes].sort((a, b) => a.number - b.number)[2]!;
    expect(
      await saveSeasonPlan(
        form({
          projectSlug: slug,
          [`title_${e3.id}`]: "The Rival",
          [`synopsis_${e3.id}`]: "A rival chef arrives.",
        }),
      ),
    ).toMatchObject({ ok: true, message: "Plan saved." });
    data = (await repo.loadProject(slug))!;
    expect(data.episodes.find((e) => e.id === e3.id)).toMatchObject({
      title: "The Rival",
      synopsis: "A rival chef arrives.",
    });

    // refine: Prism gets the current plan and the note, and returns the whole revised plan to review
    expect(await planSeason(form({ projectSlug: slug, refine: "1", note: " " }))).toMatchObject({
      ok: false,
      error: "Tell Prism what to change in the plan.",
    });
    expect(
      await planSeason(form({ projectSlug: slug, refine: "1", note: "Make episode 3 darker." })),
    ).toMatchObject({ ok: true, message: "Prism is revising the plan…" });
    const refined = (await proposalsOf(slug))
      .filter((p) => p.mode === "brainstorm")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]!;
    expect(refined.instruction).toContain("Creator's note: Make episode 3 darker.");
    expect(refined.context.seasonPlan).toHaveLength(24);
    expect(refined.context.seasonPlan!.find((p) => p.episode === 3)).toMatchObject({ title: "The Rival" });
    // nothing changes until the creator uses it
    await work();
    expect((await repo.loadProject(slug))!.episodes.find((e) => e.id === e3.id)!.title).toBe("The Rival");
    expect(await applySeasonPlan(form({ projectSlug: slug, proposalId: refined.id }))).toMatchObject({
      ok: true,
    });
    expect((await repo.loadProject(slug))!.episodes.find((e) => e.id === e3.id)!.title).not.toBe("The Rival");
  });

  it("paid: refining is priced as a ceiling for the longest note, and accepted within it", async () => {
    const { slug } = await newSeries();
    let data = (await repo.loadProject(slug))!;
    for (const e of data.episodes)
      await repo.upsert(data.project.id, "episodes", { ...e, synopsis: `Plan ${e.number}.` });
    process.env.PRISM_STUDIO_ALLOW_PAID_STORY_AI = "true";
    delete process.env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER;
    data = (await repo.loadProject(slug))!;
    const q = quoteSeasonPlan(data, null, { refine: true });
    if (!q.ok) throw new Error(q.reason);
    const note = "東".repeat(600); // the longest note, in the densest script
    expect(
      await planSeason(
        form({ projectSlug: slug, refine: "1", note, model: q.model, confirmedTotalUsd: q.usd.toFixed(4) }),
      ),
    ).toMatchObject({ ok: true });
    const [p] = (await proposalsOf(slug)).filter((x) => x.mode === "brainstorm");
    expect(p).toMatchObject({ spendAuthorization: "confirmed" });
    expect(p!.estimate.usd).toBeLessThanOrEqual(q.usd);
  });

  it("a Bible draft's ideas are read as its fields: by name or label, list fields one item a line", () => {
    expect(
      parseBibleIdeas([
        { title: "genre", detail: " Romantic comedy " },
        { title: "Visual Style", detail: "Warm tungsten interiors." },
        {
          title: "cinematographyRules",
          detail: "- Lock the camera at dinner\n2. Handheld only when she lies\n\n",
        },
        { title: "Something else", detail: "ignored" },
        { title: "genre", detail: "a second genre is ignored" },
      ]),
    ).toEqual({
      genre: "Romantic comedy",
      visualStyle: "Warm tungsten interiors.",
      cinematographyRules: ["Lock the camera at dinner", "Handheld only when she lies"],
    });
  });

  it("the Bible is drafted and refined with Prism, reviewed field by field, applied only where ticked", async () => {
    const { slug } = await newSeries();
    let data = (await repo.loadProject(slug))!;
    // a plan, so the draft has one to read
    for (const e of data.episodes)
      await repo.upsert(data.project.id, "episodes", { ...e, synopsis: `Plan ${e.number}.` });
    expect(await draftBible(form({ projectSlug: slug }))).toMatchObject({
      ok: true,
      message: "Prism is drafting the Bible…",
    });
    const [draft] = (await proposalsOf(slug)).filter((p) =>
      p.instruction.startsWith("Draft the project Bible"),
    );
    expect(draft).toMatchObject({ mode: "brainstorm", status: "queued", alternativesRequested: 10 });
    expect(draft!.context.ideaCount).toBe(BIBLE_AI_FIELDS.length);
    expect(draft!.context.seasonPlan).toHaveLength(8);
    // the worker's answer: one idea per field
    const claimed = (await repo.writing.claim("w", 60_000, new Date().toISOString()))!;
    expect(claimed.id).toBe(draft!.id);
    await repo.writing.complete(draft!.id, "w", {
      result: {
        message: "Here is a Bible.",
        alternatives: [],
        ideas: BIBLE_AI_FIELDS.map((f) => ({
          title: f.key,
          detail: f.list ? `First ${f.key}\nSecond ${f.key}` : `Prism ${f.label}`,
        })),
      },
      usage: { inputTokens: 1, outputTokens: 1 },
      actualUsd: 0,
      providerCalls: 1,
      now: new Date().toISOString(),
    });
    expect(await applyBibleDraft(form({ projectSlug: slug, proposalId: draft!.id }))).toMatchObject({
      ok: false,
      error: "Tick the fields you want to use.",
    });
    const before = (await repo.loadProject(slug))!.bible;
    expect(
      await applyBibleDraft(
        form({ projectSlug: slug, proposalId: draft!.id, use_genre: "1", use_cinematographyRules: "1" }),
      ),
    ).toMatchObject({ ok: true, message: "2 fields applied." });
    data = (await repo.loadProject(slug))!;
    expect(data.bible.genre).toBe("Prism Genre");
    expect(data.bible.cinematographyRules).toEqual([
      "First cinematographyRules",
      "Second cinematographyRules",
    ]);
    // everything not ticked is as it was (the premise, the house guardrails, the format)
    expect(data.bible.premise).toBe(before.premise);
    expect(data.bible.tone).toBe(before.tone);
    expect(data.bible.guardrails).toEqual(before.guardrails);
    expect(data.bible.aspectRatio).toBe(before.aspectRatio);

    // refine: a note is required; Prism gets the Bible as it stands
    expect(await draftBible(form({ projectSlug: slug, refine: "1", note: "" }))).toMatchObject({
      ok: false,
      error: "Tell Prism what to change in the Bible.",
    });
    expect(await draftBible(form({ projectSlug: slug, refine: "1", note: "Warmer, please." }))).toMatchObject(
      {
        ok: true,
        message: "Prism is revising the Bible…",
      },
    );
    const refine = (await proposalsOf(slug)).find((p) =>
      p.instruction.startsWith("Revise the project Bible"),
    )!;
    expect(refine.instruction).toContain("Creator's note: Warmer, please.");
    expect(refine.context.bible).toMatchObject({ genre: "Prism Genre" });

    // writing a whole Episode follows the Bible: what it has goes with the request
    expect(await writeWhole(form({ projectSlug: slug, scope: "one" }))).toEqual({ ok: true });
    const whole = (await proposalsOf(slug)).find((p) => p.context.longForm)!;
    expect(whole.context.bible).toMatchObject({ genre: "Prism Genre" });
    expect(whole.context.bible!.visualStyle).toBeUndefined(); // empty fields are not sent
    expect(whole.instruction).toContain("follow it");
  });

  it("paid: drafting and refining the Bible are priced first and accepted within that price", async () => {
    const { slug } = await newSeries();
    process.env.PRISM_STUDIO_ALLOW_PAID_STORY_AI = "true";
    delete process.env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER;
    const data = (await repo.loadProject(slug))!;
    const d = quoteBible(data);
    const r = quoteBible(data, null, { refine: true });
    if (!d.ok || !r.ok) throw new Error("not priced");
    expect(await draftBible(form({ projectSlug: slug, model: d.model }))).toMatchObject({
      ok: false,
      error: expect.stringContaining("Confirm that amount"),
    });
    expect(
      await draftBible(form({ projectSlug: slug, model: d.model, confirmedTotalUsd: d.usd.toFixed(4) })),
    ).toMatchObject({ ok: true });
    expect(
      await draftBible(
        form({
          projectSlug: slug,
          refine: "1",
          note: "東".repeat(600),
          model: r.model,
          confirmedTotalUsd: r.usd.toFixed(4),
        }),
      ),
    ).toMatchObject({ ok: true });
    const asked = (await proposalsOf(slug)).filter((p) => p.mode === "brainstorm");
    expect(asked).toHaveLength(2);
    for (const p of asked) expect(p.spendAuthorization).toBe("confirmed");
    const refined = asked.find((p) => p.instruction.startsWith("Revise"))!;
    expect(refined.estimate.usd).toBeLessThanOrEqual(r.usd);
  });

  it("a long season is planned in batches, each shown the episodes planned before it, as ONE plan", async () => {
    await createProject(form({ title: "Very Long", premise: PREMISE, episodeCount: "95" }));
    const slug = "very-long";
    expect(await planSeason(form({ projectSlug: slug }))).toMatchObject({ ok: true });
    const queued = await newest(slug, "Plan season 1");
    expect(queued.context.planBatch).toEqual({ size: PLAN_BATCH, total: 95 });
    const { sent, run } = recordingWork();
    await run();
    // 40 + 40 + 15: each batch asked only for its own episodes
    expect(sent.map((r) => r.count)).toEqual([40, 40, 15]);
    expect(sent[0]!.instruction).toContain("episodes 1 to 40 of 95");
    expect(sent[2]!.instruction).toContain("episodes 81 to 95 of 95");
    expect(sent[2]!.instruction).toContain("bring the season to its ending");
    expect(sent[0]!.context.plannedSoFar).toBeUndefined();
    expect(sent[1]!.context.plannedSoFar).toHaveLength(40);
    expect(sent[2]!.context.plannedSoFar).toHaveLength(80);
    // the last 60 in full, the earlier ones by title (so a 500-episode plan still fits the model)
    expect(sent[2]!.context.plannedSoFar![0]!.detail).toBe("");
    expect(sent[2]!.context.plannedSoFar![19]!.detail).toBe("");
    expect(sent[2]!.context.plannedSoFar![20]!.detail).not.toBe("");
    expect(sent.every((r) => r.context.planBatch === undefined)).toBe(true);
    const done = await newest(slug, "Plan season 1");
    expect(done.status).toBe("ready");
    expect(done.result!.ideas).toHaveLength(95);
    expect(done.providerCalls).toBe(3);
  });

  it("Prism's plan is edited before it is used, refined with the edits, or set aside for the plan you had", async () => {
    const { slug } = await newSeries();
    await planSeason(form({ projectSlug: slug }));
    await work();
    const draft = await newest(slug, "Plan season 1");
    const data = (await repo.loadProject(slug))!;
    const eps = [...data.episodes].sort((a, b) => a.number - b.number);
    // the editor holds Prism's plan; the creator edits episode 2 and saves the rest as Prism wrote it
    const fields: Record<string, string> = { projectSlug: slug, proposalId: draft.id, intent: "save" };
    eps.forEach((e, i) => {
      fields[`title_${e.id}`] = draft.result!.ideas[i]!.title;
      fields[`synopsis_${e.id}`] = draft.result!.ideas[i]!.detail;
    });
    fields[`title_${eps[1]!.id}`] = "My Own Title";
    expect(await editSeasonPlan(form(fields))).toMatchObject({ ok: true, message: "Plan saved." });
    let saved = (await repo.loadProject(slug))!;
    expect(saved.episodes.every((e) => e.synopsis.trim())).toBe(true);
    expect(saved.episodes.find((e) => e.id === eps[1]!.id)!.title).toBe("My Own Title");
    // the draft is now older than the Episodes: no longer shown as one to review
    expect(saved.episodes.every((e) => e.updatedAt >= draft.createdAt)).toBe(true);

    // refine with an unsaved edit: the edit is saved first, and Prism gets it
    expect(await editSeasonPlan(form({ projectSlug: slug, intent: "refine", note: "" }))).toMatchObject({
      ok: false,
      error: "Tell Prism what to change in the plan.",
    });
    expect(
      await editSeasonPlan(
        form({
          projectSlug: slug,
          intent: "refine",
          note: "Add a rival.",
          [`title_${eps[2]!.id}`]: "The Rival",
          [`synopsis_${eps[2]!.id}`]: "A rival arrives.",
        }),
      ),
    ).toMatchObject({ ok: true, message: "Plan saved. Prism is revising it…" });
    saved = (await repo.loadProject(slug))!;
    expect(saved.episodes.find((e) => e.id === eps[2]!.id)!.title).toBe("The Rival");
    const refine = await newest(slug, "Revise the season plan");
    expect(refine.instruction).toContain("Creator's note: Add a rival.");
    expect(refine.context.seasonPlan!.find((p) => p.episode === 3)).toMatchObject({
      title: "The Rival",
      synopsis: "A rival arrives.",
    });

    // keep my plan: the revision is set aside, the Episodes untouched
    await work();
    const revised = await newest(slug, "Revise the season plan");
    expect(revised.status).toBe("ready");
    expect(
      await editSeasonPlan(form({ projectSlug: slug, intent: "keep", proposalId: revised.id })),
    ).toMatchObject({ ok: true, message: "Kept your plan." });
    expect((await newest(slug, "Revise the season plan")).status).toBe("rejected");
    expect((await repo.loadProject(slug))!.episodes.find((e) => e.id === eps[2]!.id)!.title).toBe(
      "The Rival",
    );
  });

  it("the creator can write the plan with no AI at all", async () => {
    const { slug, data } = await newSeries();
    const e1 = [...data.episodes].sort((a, b) => a.number - b.number)[0]!;
    expect(
      await editSeasonPlan(
        form({ projectSlug: slug, [`title_${e1.id}`]: "Pilot", [`synopsis_${e1.id}`]: "She says no." }),
      ),
    ).toMatchObject({ ok: true, message: "Plan saved." });
    expect((await repo.loadProject(slug))!.episodes.find((e) => e.id === e1.id)).toMatchObject({
      title: "Pilot",
      synopsis: "She says no.",
    });
    expect(await proposalsOf(slug)).toHaveLength(0);
  });

  it("Prism's Bible draft is edited before it is applied, refined as edited, or discarded", async () => {
    const { slug } = await newSeries();
    await draftBible(form({ projectSlug: slug }));
    const draft = await newest(slug, "Draft the project Bible");
    await answerBible(draft.id, (k, list) => (list ? `One ${k}\nTwo ${k}` : `Prism ${k}`));

    // apply: the ticked fields, as edited
    expect(
      await reviewBible(
        form({
          projectSlug: slug,
          proposalId: draft.id,
          intent: "apply",
          use_genre: "1",
          text_genre: "Edited genre",
          use_canonFacts: "1",
          text_canonFacts: "- Fact one\n\nFact two",
          text_tone: "an edit that is not ticked",
        }),
      ),
    ).toMatchObject({ ok: true, message: "2 fields applied." });
    let bible = (await repo.loadProject(slug))!.bible;
    expect(bible.genre).toBe("Edited genre");
    expect(bible.canonFacts).toEqual(["Fact one", "Fact two"]);
    expect(bible.tone).not.toBe("an edit that is not ticked");

    // refine the draft: Prism gets the draft as edited, not the Bible; the Bible is not changed
    await draftBible(form({ projectSlug: slug }));
    const second = await newest(slug, "Draft the project Bible");
    await answerBible(second.id, (k) => `Second ${k}`);
    const fields: Record<string, string> = {
      projectSlug: slug,
      proposalId: second.id,
      intent: "refine",
      note: "Warmer.",
    };
    for (const f of BIBLE_AI_FIELDS) fields[`text_${f.key}`] = `Second ${f.key}`;
    fields.text_visualStyle = "My edited look";
    expect(await reviewBible(form({ ...fields, note: "" }))).toMatchObject({
      ok: false,
      error: "Tell Prism what to change in the draft.",
    });
    expect(await reviewBible(form(fields))).toMatchObject({
      ok: true,
      message: "Prism is revising the draft…",
    });
    const refine = await newest(slug, "Revise the project Bible");
    expect(refine.instruction).toContain("Creator's note: Warmer.");
    expect(refine.context.bible).toMatchObject({ visualStyle: "My edited look", genre: "Second genre" });
    bible = (await repo.loadProject(slug))!.bible;
    expect(bible.visualStyle).not.toBe("My edited look");

    // discard
    await answerBible(refine.id, (k) => `Third ${k}`);
    expect(
      await reviewBible(form({ projectSlug: slug, proposalId: refine.id, intent: "discard" })),
    ).toMatchObject({ ok: true, message: "Draft discarded." });
    expect((await newest(slug, "Revise the project Bible")).status).toBe("rejected");
  });

  it("paid: a refine is priced for the longest plan or draft that can be typed, and accepted within it", async () => {
    const { slug } = await newSeries();
    process.env.PRISM_STUDIO_ALLOW_PAID_STORY_AI = "true";
    delete process.env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER;
    const data = (await repo.loadProject(slug))!;
    // the price shown before anything is typed
    const plan = quoteSeasonPlan(data, null, { refine: true });
    if (!plan.ok) throw new Error(plan.reason);
    const fields: Record<string, string> = {
      projectSlug: slug,
      intent: "refine",
      note: "東".repeat(600),
      model: plan.model,
      confirmedTotalUsd: plan.usd.toFixed(4),
    };
    for (const e of data.episodes) {
      fields[`title_${e.id}`] = "東".repeat(120);
      fields[`synopsis_${e.id}`] = "東".repeat(2000);
    }
    const refined = await editSeasonPlan(form(fields));
    if (!refined.ok) throw new Error(refined.error);
    const asked = await newest(slug, "Revise the season plan");
    expect(asked.spendAuthorization).toBe("confirmed");
    expect(asked.estimate.usd).toBeLessThanOrEqual(plan.usd);
  });

  it("paid: refining a Bible draft is priced for every field at its longest, and accepted within it", async () => {
    const { slug } = await newSeries();
    process.env.PRISM_STUDIO_ALLOW_PAID_STORY_AI = "true";
    delete process.env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER;
    const data = (await repo.loadProject(slug))!;
    const d = quoteBible(data);
    const r = quoteBible(data, null, { refine: true });
    if (!d.ok || !r.ok) throw new Error("not priced");
    await draftBible(form({ projectSlug: slug, model: d.model, confirmedTotalUsd: d.usd.toFixed(4) }));
    const draft = await newest(slug, "Draft the project Bible");
    await answerBible(draft.id, () => "x");
    const bf: Record<string, string> = {
      projectSlug: slug,
      proposalId: draft.id,
      intent: "refine",
      note: "東".repeat(600),
      model: r.model,
      confirmedTotalUsd: r.usd.toFixed(4),
    };
    for (const f of BIBLE_AI_FIELDS) bf[`text_${f.key}`] = "東".repeat(1500);
    const refined = await reviewBible(form(bf));
    if (!refined.ok) throw new Error(refined.error);
    const asked = await newest(slug, "Revise the project Bible");
    expect(asked.spendAuthorization).toBe("confirmed");
    expect(asked.estimate.usd).toBeLessThanOrEqual(r.usd);
  });

  it("paid: a 200-episode season is priced (in batches) and fits the per-request limit", async () => {
    process.env.PRISM_STUDIO_ALLOW_PAID_STORY_AI = "true";
    delete process.env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER;
    await createProject(form({ title: "Two Hundred", premise: PREMISE, episodeCount: "200" }));
    const data = (await repo.loadProject("two-hundred"))!;
    expect(data.episodes).toHaveLength(200);
    const q = quoteSeasonPlan(data);
    expect(q).toMatchObject({ ok: true, paid: true });
    if (q.ok) expect(q.usd).toBeLessThan(0.25);
  });

  it("a length sizes how a whole Episode or film is written: about a page a minute, in parts", () => {
    expect(longFormPlan("series", 32_000)).toEqual({ kind: "episode", parts: 2, partTokens: 8_000 });
    // about five minutes a part (a model writes a short stretch in full), with up to two parts in reserve for when the
    // text runs short; each part's budget is twice its share
    expect(longFormPlan("series", 32_000, 20)).toEqual({
      kind: "episode",
      parts: 4,
      partTokens: 6_000,
      minutes: 20,
      extraParts: 2,
    });
    expect(longFormPlan("series", 32_000, 24)).toEqual({
      kind: "episode",
      parts: 5,
      partTokens: 5_760,
      minutes: 24,
      extraParts: 2,
    });
    expect(longFormPlan("series", 32_000, 60)).toEqual({
      kind: "episode",
      parts: MAX_LONG_FORM_PARTS,
      partTokens: 6_000,
      minutes: 60,
    });
    expect(longFormPlan("short", 32_000, 5)).toMatchObject({ parts: 1, partTokens: 6_000, extraParts: 2 });
    // a very long film gets bigger parts, never more than the most parts, never above the model's maximum
    const epic = longFormPlan("film", 32_000, 600);
    expect(epic.parts).toBe(MAX_LONG_FORM_PARTS);
    expect(epic.partTokens).toBeLessThanOrEqual(32_000);
    expect(epic.parts * epic.partTokens).toBeGreaterThanOrEqual(600 * 600);
  });

  it("the plan and the script are told each episode's length", () => {
    expect(lengthLine(24)).toContain("about 24 minutes on screen: about 24 screenplay pages");
    expect(
      runtimesLine([
        { number: 1, targetMinutes: 24 },
        { number: 2, targetMinutes: 24 },
        { number: 3, targetMinutes: 45 },
        { number: 4, targetMinutes: null },
        { number: 5, targetMinutes: 24 },
      ]),
    ).toBe(
      "Runtimes (pace what happens in each episode to fit): episodes 1–2: 24 min; episode 3: 45 min; episode 5: 24 min.",
    );
    expect(runtimesLine([{ number: 1 }, { number: 2, targetMinutes: null }])).toBe("");
  });

  it("each episode's length is set in the plan editor and used when it is planned and written", async () => {
    const { slug, data } = await newSeries();
    const eps = [...data.episodes].sort((a, b) => a.number - b.number);
    const fields: Record<string, string> = { projectSlug: slug };
    for (const e of eps) {
      fields[`title_${e.id}`] = e.title;
      fields[`synopsis_${e.id}`] = `Plan ${e.number}.`;
      fields[`minutes_${e.id}`] = e.number === 3 ? "45" : "24";
    }
    expect(await editSeasonPlan(form({ ...fields, [`minutes_${eps[0]!.id}`]: "0" }))).toMatchObject({
      ok: false,
      error: "An episode's length is a whole number of minutes from 1 to 600.",
    });
    expect(await editSeasonPlan(form(fields))).toMatchObject({ ok: true, message: "Plan saved." });
    let saved = (await repo.loadProject(slug))!;
    expect(saved.episodes.find((e) => e.id === eps[2]!.id)!.targetMinutes).toBe(45);
    expect(saved.episodes.find((e) => e.id === eps[0]!.id)!.targetMinutes).toBe(24);

    // the plan is told the runtimes
    await planSeason(form({ projectSlug: slug }));
    expect((await newest(slug, "Plan season 1")).instruction).toContain(
      "episodes 1–2: 24 min; episode 3: 45 min; episodes 4–8: 24 min",
    );
    // writing episode 3 is sized to 45 minutes and told so, and priced for it
    const q24 = quoteWhole(
      saved,
      saved.episodes.find((e) => e.id === eps[0]!.id)!,
    );
    const q45 = quoteWhole(
      saved,
      saved.episodes.find((e) => e.id === eps[2]!.id)!,
    );
    expect(q24.ok && q45.ok).toBe(true);
    expect(await writeWhole(form({ projectSlug: slug, episodeIds: eps[2]!.id }))).toEqual({ ok: true });
    const whole = (await proposalsOf(slug)).find((p) => p.context.longForm)!;
    expect(whole.context.longForm).toEqual(longFormPlan("series", 32_000, 45));
    expect(whole.instruction).toContain("It runs about 45 minutes on screen");
    // cleared: blank is no length
    expect(
      await editSeasonPlan(
        form({
          projectSlug: slug,
          ...{
            [`title_${eps[2]!.id}`]: eps[2]!.title,
            [`synopsis_${eps[2]!.id}`]: "Plan 3.",
            [`minutes_${eps[2]!.id}`]: "",
          },
        }),
      ),
    ).toMatchObject({ ok: true });
    saved = (await repo.loadProject(slug))!;
    expect(saved.episodes.find((e) => e.id === eps[2]!.id)!.targetMinutes).toBeNull();
  });

  it("a film's length is set on its own and sizes the whole film", async () => {
    await createProject(form({ title: "Runtime", premise: PREMISE, projectType: "film" }));
    const data = (await repo.loadProject("runtime"))!;
    const screenplay = data.episodes[0]!;
    expect(screenplay.targetMinutes ?? null).toBeNull();
    expect(
      await setRuntime(form({ projectSlug: "runtime", episodeId: screenplay.id, minutes: "100" })),
    ).toMatchObject({ ok: true, message: "Length set to 100 minutes." });
    expect(await writeWhole(form({ projectSlug: "runtime", scope: "one" }))).toEqual({ ok: true });
    const [p] = (await proposalsOf("runtime")).filter((x) => x.context.longForm);
    expect(p!.context.longForm).toEqual(longFormPlan("film", 32_000, 100));
    expect(p!.context.longForm!.parts).toBe(12);
    await work();
    const [done] = (await proposalsOf("runtime")).filter((x) => x.context.longForm);
    expect(done).toMatchObject({ status: "ready", providerCalls: 12 });
  });
});
