import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "@/data/memory-repository";
import { ShotListError } from "@/data/shot-list-repository";
import { bibleSchema, characterSchema, locationSchema, lookSchema } from "@/domain/schemas";
import { canPlanScene } from "@/domain/episode-shots";
import { FakeStoryProvider } from "@/story/providers/fake";
import { createStoryRegistry } from "@/story/registry";
import { StoryWorker } from "@/story/worker";

/**
 * The Shots step of a whole Episode through the REAL actions on the memory store, with the free test planner: every
 * chosen Scene is planned for one confirmation, nothing is created until the creator says so, and the Shots are made
 * with their Location, the people in frame and what each one wears in that Scene.
 */
vi.hoisted(() => {
  process.env.PRISM_STUDIO_INLINE_WORKER = "0";
  process.env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER = "1";
  process.env.PRISM_STUDIO_STORY_AI_PROVIDERS = "openai";
  process.env.PRISM_STUDIO_SHOW_TEST_MODELS = "1";
  delete process.env.PRISM_STUDIO_ALLOW_PAID_STORY_AI;
});
const world = vi.hoisted(() => ({ repo: null as unknown, redirects: [] as string[] }));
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
vi.mock("@/server/storage", () => ({
  getUploadStorage: async () => null,
  storageForAsset: async () => null,
  checksum: (b: Uint8Array) => createHash("sha256").update(b).digest("hex"),
}));

import { createProject, saveScript } from "../actions";
import { episodeShotsState } from "../episode-shots";
import { createEpisodeShots, planEpisodeShots, submitShotListReview } from "../shot-list-actions";

const form = (fields: Record<string, string | string[]>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const x of [v].flat()) f.append(k, x);
  return f;
};
const now = () => new Date().toISOString();

const SCRIPT = [
  "INT. HOME GYM - DAY",
  "",
  "Yumeko dribbles alone under the far hoop.",
  "",
  "YUMEKO",
  "One more.",
  "",
  "COACH ABE",
  "Feet first, then hands.",
  "",
  "EXT. SCHOOL COURTYARD - LUNCHTIME",
  "",
  "YUMEKO",
  "I'm starving.",
  "",
  "SEAN",
  "You always are.",
  "",
  "INT. EMPTY HALLWAY - NIGHT",
  "",
  "A locker door swings in the dark.",
  "",
].join("\n");

let repo: MemoryRepository;
let slug: string;
let projectId: string;
let fetchSpy: ReturnType<typeof vi.spyOn>;
const ids = {} as Record<"yumeko" | "sean" | "coach" | "game" | "school" | "away" | "gym", string>;
const load = async () => (await repo.loadProject(slug))!;
const episode = async () => (await load()).episodes.find((e) => e.number === 1)!;
const state = async () => episodeShotsState(await load(), await episode());
const sceneId = async (n: string) => (await state()).scenes.find((s) => s.number === n)!.sceneId;
const work = () =>
  new StoryWorker({
    store: repo.story,
    writing: repo.writing,
    shotLists: repo.shotLists,
    registry: createStoryRegistry({ PRISM_STUDIO_STORY_AI_PROVIDERS: "" }, [new FakeStoryProvider()]),
    workerId: "test-worker",
  }).tick(10);

async function character(name: string, partSize: "lead" | "supporting") {
  const c = characterSchema.parse({
    id: randomUUID(),
    projectId,
    name,
    role: "",
    description: `About ${name}.`,
    personality: "",
    behaviorNotes: "",
    physicalDescription: "",
    continuityRules: [],
    signatureBehavior: "",
    relationshipNotes: "",
    partSize,
    createdAt: now(),
    updatedAt: now(),
  });
  await repo.upsert(projectId, "characters", c);
  return c.id;
}
async function look(characterId: string, name: string) {
  const l = lookSchema.parse({
    id: randomUUID(),
    projectId,
    characterId,
    episodeId: null,
    name,
    wardrobe: `${name} wardrobe`,
    shoes: "",
    jewelry: "",
    hair: "",
    makeup: "",
    grooming: "",
    bodyNotes: "",
    accessories: "",
    referenceAssetIds: [],
    locked: false,
  });
  await repo.upsert(projectId, "looks", l);
  return l.id;
}

beforeEach(async () => {
  repo = new MemoryRepository();
  world.repo = repo;
  world.redirects = [];
  fetchSpy = vi.spyOn(globalThis, "fetch");
  expect(
    await createProject(
      form({ title: "Court Lines", premise: "Two rival captains fall for the game.", defaultLanguage: "en" }),
    ),
  ).toMatchObject({ ok: true });
  slug = world.redirects.at(-1)!.split("/")[2]!;
  const data = await load();
  projectId = data.project.id;
  ids.yumeko = await character("Yumeko", "lead");
  ids.sean = await character("Sean", "lead");
  ids.coach = await character("Coach Abe", "supporting");
  ids.game = await look(ids.yumeko, "Game uniform");
  ids.school = await look(ids.yumeko, "School uniform");
  ids.away = await look(ids.sean, "Away uniform");
  // what the Looks step records about when each is worn
  await repo.saveBible(
    bibleSchema.parse({
      ...data.bible,
      continuityRules: [
        "Yumeko wears: Game uniform (All gym scenes); School uniform (School courtyard and gate).",
      ],
      updatedAt: now(),
    }),
  );
  const gym = locationSchema.parse({
    id: randomUUID(),
    projectId,
    name: "Home Gym",
    description: "",
    geography: "",
    zones: [],
    entrances: [],
    lighting: "",
    recurringProps: [],
    referenceAssetIds: [],
    locked: false,
    set3d: null,
  });
  await repo.upsert(projectId, "locations", gym);
  ids.gym = gym.id;
  expect(
    await saveScript(form({ projectSlug: slug, episodeId: (await episode()).id, scriptText: SCRIPT })),
  ).toMatchObject({ ok: true });
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled(); // no provider is ever reached
  fetchSpy.mockRestore();
  delete process.env.PRISM_STUDIO_ALLOW_PAID_STORY_AI;
  process.env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER = "1";
  process.env.PRISM_STUDIO_SHOW_TEST_MODELS = "1";
});

const planForm = async (numbers: string[], extra: Record<string, string> = {}) =>
  form({
    projectSlug: slug,
    episodeId: (await episode()).id,
    sceneId: await Promise.all(numbers.map(sceneId)),
    ...extra,
  });

describe("the Shots step of an Episode", () => {
  it("shows every scene with what planning costs and what everyone would wear there", async () => {
    const s = await state();
    expect(s.writer).toMatchObject({ paid: false });
    expect(s.scenes.map((x) => [x.number, x.heading, x.lines, x.status, x.costUsd])).toEqual([
      ["1", "INT. HOME GYM - DAY", 2, "none", 0],
      ["2", "EXT. SCHOOL COURTYARD - LUNCHTIME", 2, "none", 0],
      ["3", "INT. EMPTY HALLWAY - NIGHT", 0, "none", 0],
    ]);
    // the gym calls for the game uniform, the courtyard for the school one; one Look is worn everywhere; none is none
    expect(s.scenes[0]!.wardrobe.map((w) => [w.name, w.lookId])).toEqual([
      ["Yumeko", ids.game],
      ["Coach Abe", null],
    ]);
    expect(s.scenes[1]!.wardrobe.map((w) => [w.name, w.lookId])).toEqual([
      ["Yumeko", ids.school],
      ["Sean", ids.away],
    ]);
    expect(s.scenes[2]!.wardrobe).toEqual([]);
    // only the gym is a Location so far: the other scenes' shots would have no place
    expect(s.scenes.map((x) => x.placed)).toEqual([true, false, false]);
  });

  it("plans the ticked scenes for one confirmation; nothing is created until the creator says so", async () => {
    const r = await planEpisodeShots(await planForm(["1", "2"]));
    expect(r).toMatchObject({ ok: true, message: "Prism is planning the shots of 2 scenes…" });
    expect((await state()).scenes.map((x) => x.status)).toEqual(["planning", "planning", "none"]);
    // asked again while Prism is at it: nothing is queued twice
    expect(await planEpisodeShots(await planForm(["1", "2"]))).toMatchObject({
      ok: true,
      message: "Prism is already planning those scenes.",
    });
    expect(await repo.shotLists.listForEpisode(projectId, (await episode()).id)).toHaveLength(2);

    await work();
    const s = await state();
    expect(s.scenes.map((x) => x.status)).toEqual(["planned", "planned", "none"]);
    expect(s.scenes[0]!.plan!.shots).toBeGreaterThan(1);
    // what each plan would create is listed for looking over: how close, on whom, covering how many lines
    expect(s.scenes[0]!.plan!.list).toHaveLength(s.scenes[0]!.plan!.shots);
    expect(s.scenes[0]!.plan!.list[0]).toEqual({
      title: "Gym master",
      detail: "wide · Yumeko, Coach Abe · 2 lines",
    });
    expect(s.scenes[2]).toMatchObject({ running: false, plan: null });
    expect(s.scenes[0]!.plan!.href).toMatch(
      new RegExp(`^/projects/${slug}/episodes/ep-1/scenes/[^/]+/plan\\?proposal=${s.scenes[0]!.plan!.id}$`),
    );
    expect((await load()).shots).toEqual([]);
  });

  it("creates the planned shots together: each with its place, the people in frame and what they wear there", async () => {
    await planEpisodeShots(await planForm(["1", "2", "3"]));
    await work();
    const planned = await state();
    const [one, two, three] = planned.scenes;
    // the creator leaves scene 3 for later and changes what Yumeko wears in the courtyard
    const r = await createEpisodeShots(
      form({
        projectSlug: slug,
        episodeId: (await episode()).id,
        proposalId: [one!.plan!.id, two!.plan!.id],
        [`look:${two!.sceneId}:${ids.yumeko}`]: ids.game,
        // a Look that is not Sean's is not taken
        [`look:${two!.sceneId}:${ids.sean}`]: ids.school,
      }),
    );
    const count = one!.plan!.shots + two!.plan!.shots;
    expect(r).toMatchObject({ ok: true, message: `Created ${count} shots in 2 scenes.` });

    const data = await load();
    expect(data.shots).toHaveLength(count);
    const inScene = (id: string) =>
      data.shots.filter((s) => s.sceneId === id).sort((a, b) => a.order - b.order);
    const wearing = (sceneOf: string, who: string) => [
      ...new Set(
        inScene(sceneOf)
          .flatMap((s) => s.characters)
          .filter((c) => c.characterId === who)
          .map((c) => c.lookId),
      ),
    ];
    expect(inScene(one!.sceneId).map((s) => s.shotCode)).toEqual(
      inScene(one!.sceneId).map((_, i) => `1${String.fromCharCode(65 + i)}`),
    );
    // the gym scene: the Location the heading names, the game uniform, and the coach (who has no Look) in none
    expect(inScene(one!.sceneId).every((s) => s.spatial.locationId === ids.gym)).toBe(true);
    expect(wearing(one!.sceneId, ids.yumeko)).toEqual([ids.game]);
    expect(wearing(one!.sceneId, ids.coach)).toEqual([null]);
    // the courtyard: the creator's choice for Yumeko, and Sean's own Look
    expect(wearing(two!.sceneId, ids.yumeko)).toEqual([ids.game]);
    expect(wearing(two!.sceneId, ids.sean)).toEqual([ids.away]);
    // every line of both scenes is covered by a shot
    const covered = new Set(data.shots.flatMap((s) => s.audio.dialogueLineIds));
    expect(data.dialogueLines.every((l) => covered.has(l.id))).toBe(true);

    const after = await state();
    expect(after.scenes.map((x) => [x.status, x.shots])).toEqual([
      ["made", one!.plan!.shots],
      ["made", two!.plan!.shots],
      ["planned", 0],
    ]);
    // done once: the same lists cannot be created again
    const again = await createEpisodeShots(
      form({ projectSlug: slug, episodeId: (await episode()).id, proposalId: [one!.plan!.id] }),
    );
    expect(again).toMatchObject({ ok: false });
    expect((await load()).shots).toHaveLength(count);
    // scene 3 is still there to create, with what the planner proposed
    expect(
      await createEpisodeShots(
        form({ projectSlug: slug, episodeId: (await episode()).id, proposalId: [three!.plan!.id] }),
      ),
    ).toMatchObject({
      ok: true,
      message: `Created ${three!.plan!.shots} shot${three!.plan!.shots === 1 ? "" : "s"} in 1 scene.`,
    });
  });

  it("a scene whose script changed after its plan is skipped and named; the others are still created", async () => {
    await planEpisodeShots(await planForm(["1", "2"]));
    await work();
    const before = await state();
    expect(
      await saveScript(
        form({
          projectSlug: slug,
          episodeId: (await episode()).id,
          scriptText: SCRIPT.replace("I'm starving.", "I could eat the whole canteen."),
        }),
      ),
    ).toMatchObject({ ok: true });
    expect((await state()).scenes.map((x) => x.status)).toEqual(["planned", "stale", "none"]);
    const r = await createEpisodeShots(
      form({
        projectSlug: slug,
        episodeId: (await episode()).id,
        proposalId: before.scenes.slice(0, 2).map((s) => s.plan!.id),
      }),
    );
    expect(r).toMatchObject({ ok: true });
    expect(r.ok ? r.message : "").toContain(`Created ${before.scenes[0]!.plan!.shots} shots in 1 scene.`);
    expect(r.ok ? r.message : "").toContain("Not created: Scene 2: The Scene's screenplay changed");
    expect((await load()).shots.every((s) => s.sceneId === before.scenes[0]!.sceneId)).toBe(true);
  });

  it("a lead whose name is not exactly their cue is in frame for their own lines, and dressed", async () => {
    // the Character is "Sean (Court style)"; the script says SEAN
    const sean = (await load()).characters.find((c) => c.id === ids.sean)!;
    await repo.upsert(projectId, "characters", { ...sean, name: "Sean (Court style)", updatedAt: now() });
    await planEpisodeShots(await planForm(["2"]));
    await work();
    const two = (await state()).scenes[1]!;
    const record = (await repo.shotLists.listForEpisode(projectId, (await episode()).id))[0]!;
    const key = record.context.characters.find((c) => c.id === ids.sean)!.key;
    expect(record.context.dialogue.map((l) => [l.speaker, l.characterKey])).toContainEqual(["SEAN", key]);
    expect(
      await createEpisodeShots(
        form({ projectSlug: slug, episodeId: (await episode()).id, proposalId: [two.plan!.id] }),
      ),
    ).toMatchObject({ ok: true });
    const data = await load();
    const his = data.dialogueLines.find((l) => l.characterId === ids.sean)!;
    const shot = data.shots.find((s) => s.audio.dialogueLineIds.includes(his.id))!;
    expect(shot.characters.find((c) => c.characterId === ids.sean)).toMatchObject({ lookId: ids.away });
  });

  it("a scene nobody speaks in: the people its plan puts in frame are shown and dressed", async () => {
    expect(
      await saveScript(
        form({
          projectSlug: slug,
          episodeId: (await episode()).id,
          scriptText: `${SCRIPT}\nEXT. SCHOOL GATE - DUSK\n\nYumeko waits by the gate, bag at her feet.\n`,
        }),
      ),
    ).toMatchObject({ ok: true });
    // until it is planned the step only knows who speaks
    expect((await state()).scenes[3]).toMatchObject({ heading: "EXT. SCHOOL GATE - DUSK", wardrobe: [] });
    await planEpisodeShots(await planForm(["4"]));
    await work();
    const four = (await state()).scenes[3]!;
    expect(four.status).toBe("planned");
    expect(four.wardrobe.map((w) => [w.name, w.lookId])).toEqual([["Yumeko", ids.school]]);
    expect(
      await createEpisodeShots(
        form({ projectSlug: slug, episodeId: (await episode()).id, proposalId: [four.plan!.id] }),
      ),
    ).toMatchObject({ ok: true });
    const shots = (await load()).shots.filter((s) => s.sceneId === four.sceneId);
    expect(shots.length).toBeGreaterThan(0);
    expect(shots.flatMap((s) => s.characters).map((c) => [c.characterId, c.lookId])).toContainEqual([
      ids.yumeko,
      ids.school,
    ]);
  });

  it("a plan Prism could not write says why, and the scene is offered again", async () => {
    await planEpisodeShots(await planForm(["1"]));
    // a worker that does not have the model
    await new StoryWorker({
      store: repo.story,
      writing: repo.writing,
      shotLists: repo.shotLists,
      registry: createStoryRegistry({ PRISM_STUDIO_STORY_AI_PROVIDERS: "" }, []),
      workerId: "empty-worker",
    }).tick(10);
    const failed = (await state()).scenes[0]!;
    expect(failed).toMatchObject({
      status: "failed",
      failure: "That model is not available on the worker.",
    });
    expect(canPlanScene(failed)).toBe(true);
    expect(await planEpisodeShots(await planForm(["1"]))).toMatchObject({ ok: true });
    await work();
    expect((await state()).scenes[0]).toMatchObject({ status: "planned", failure: null });
  });

  it("one scene that cannot be started does not stop the others, and is named", async () => {
    const create = repo.shotLists.create.bind(repo.shotLists);
    const two = await sceneId("2");
    const spy = vi.spyOn(repo.shotLists, "create").mockImplementation(async (p) => {
      if (p.sceneId === two) throw new ShotListError("invalid", "The Scene is being changed.");
      return create(p);
    });
    const r = await planEpisodeShots(await planForm(["1", "2", "3"]));
    spy.mockRestore();
    expect(r).toEqual({
      ok: false,
      error: "Prism is planning the shots of 2 scenes. Not started: Scene 2: The Scene is being changed.",
      fieldErrors: undefined,
    });
    expect((await state()).scenes.map((x) => x.status)).toEqual(["planning", "none", "planning"]);
  });

  it("a scene's own plan page dresses its shots the same way", async () => {
    await planEpisodeShots(await planForm(["2"]));
    await work();
    const two = (await state()).scenes[1]!;
    expect(
      await submitShotListReview(form({ projectSlug: slug, proposalId: two.plan!.id, intent: "apply" })),
    ).toMatchObject({ ok: true });
    const people = (await load()).shots.flatMap((s) => s.characters);
    expect([...new Set(people.filter((c) => c.characterId === ids.yumeko).map((c) => c.lookId))]).toEqual([
      ids.school,
    ]);
  });

  it("a paid writer: the total is confirmed once, each request at its own price, and nothing starts without it", async () => {
    process.env.PRISM_STUDIO_ALLOW_PAID_STORY_AI = "true";
    delete process.env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER; // only the real (paid) writer is left
    const s = await state();
    expect(s.writer).toMatchObject({ paid: true });
    const costs = s.scenes.map((x) => x.costUsd!);
    expect(costs.every((c) => c > 0)).toBe(true);
    const total = costs[0]! + costs[1]!;
    const none = async () =>
      expect(await repo.shotLists.listForEpisode(projectId, (await episode()).id)).toEqual([]);
    for (const confirmedTotalUsd of ["", (total - 0.0001).toFixed(4), costs[0]!.toFixed(4)]) {
      const r = await planEpisodeShots(
        await planForm(["1", "2"], { model: s.writer!.model, confirmedTotalUsd }),
      );
      expect(r).toMatchObject({ ok: false });
      expect(r.ok ? "" : r.error).toContain("Nothing was started");
      await none();
    }
    expect(
      await planEpisodeShots(
        await planForm(["1", "2"], { model: s.writer!.model, confirmedTotalUsd: total.toFixed(4) }),
      ),
    ).toMatchObject({ ok: true });
    const queued = await repo.shotLists.listForEpisode(projectId, (await episode()).id);
    expect(queued.map((p) => [p.status, p.spendAuthorization]).sort()).toEqual([
      ["queued", "confirmed"],
      ["queued", "confirmed"],
    ]);
    expect(queued.map((p) => p.confirmedUsd).sort()).toEqual([costs[0], costs[1]].sort());
    expect(queued.every((p) => `${p.provider}/${p.model}` === s.writer!.model)).toBe(true);
  });
});
