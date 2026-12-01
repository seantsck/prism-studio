import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "@/data/memory-repository";
import { characterSchema, dialogueLineSchema, identityRefSchema, type Character } from "@/domain/schemas";
import { castGroups, castTitle, parseCastIdeas, PERSON_LINES } from "@/domain/supporting-cast";

/**
 * Settling the supporting cast through the REAL actions on the memory store (no writer is called: Prism's answer is
 * stored as the worker would store it). A series whose scripts name the people around its two leads by what they are,
 * on both leads' sides, with roles that already have a sheet or pictures.
 */
vi.hoisted(() => {
  process.env.PRISM_STUDIO_INLINE_WORKER = "0";
  process.env.PRISM_STUDIO_ENABLE_MOCK_PROVIDER = "1";
  process.env.PRISM_STUDIO_STORY_AI_PROVIDERS = "openai";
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

import { createProject, saveScript } from "../actions";
import { applyCast, planCast } from "../supporting-cast-actions";

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const now = () => new Date().toISOString();

const EP1 = [
  "INT. HOME GYM - DAY",
  "",
  "YUMEKO",
  "Ready?",
  "",
  "TEAMMATE",
  "Always.",
  "",
  "TEAMMATE (CONT'D)",
  "Let's run it again.",
  "",
  "COACH",
  "Too slow.",
  "",
  "STUDENT",
  "Go, Yumeko!",
  "",
  "INT. AWAY GYM - NIGHT",
  "",
  "SEAN",
  "Nice shot.",
  "",
  "TEAMMATE (O.S.)",
  "Thanks, captain.",
  "",
  "COACH",
  "Again.",
  "",
  "INT. CITY ARENA - DAY",
  "",
  "SEAN",
  "We are up.",
  "",
  "YUMEKO",
  "So are we.",
  "",
  "TEAMMATE",
  "Good luck, both of you.",
  "",
  "MANAGER",
  "Benches, please.",
  "",
].join("\n");
const GIRL_LINES = PERSON_LINES + 2;
const EP2 = [
  "INT. HOME GYM - NIGHT",
  "",
  ...Array.from({ length: GIRL_LINES }, (_, i) => [
    "YUMEKO",
    `Question ${i + 1}?`,
    "",
    "GIRL",
    `Answer ${i + 1}.`,
    "",
  ]).flat(),
  "TEAMMATE (O.S.)",
  "Lock up when you leave.",
  "",
].join("\n");

let repo: MemoryRepository;
let slug: string;
let projectId: string;
const ids = {} as Record<"sean" | "yumeko" | "teammate" | "coach" | "student" | "manager" | "sato", string>;
const load = async () => (await repo.loadProject(slug))!;
const everyCharacter = async () => {
  const data = await load();
  return [...data.characters, ...(data.trashedCharacters ?? [])];
};

async function addCharacter(name: string, over: Partial<Character> = {}) {
  const c = characterSchema.parse({
    id: randomUUID(),
    projectId,
    name,
    role: "",
    description: "",
    personality: "",
    behaviorNotes: "",
    physicalDescription: "",
    continuityRules: [],
    signatureBehavior: "",
    relationshipNotes: "",
    partSize: "supporting",
    createdAt: now(),
    updatedAt: now(),
    ...over,
  });
  await repo.upsert(projectId, "characters", c);
  return c.id;
}

beforeEach(async () => {
  repo = new MemoryRepository();
  world.repo = repo;
  world.redirects = [];
  expect(
    await createProject(
      form({ title: "Court Lines", premise: "Two rival captains fall for the game.", defaultLanguage: "ja" }),
    ),
  ).toMatchObject({ ok: true });
  slug = world.redirects.at(-1)!.split("/")[2]!;
  projectId = (await load()).project.id;
  ids.sean = await addCharacter("Sean (Slam Dunk style)", { partSize: "lead", description: "A captain." });
  ids.yumeko = await addCharacter("Yumeko", { partSize: "lead", description: "A captain." });
  // roles made before the cast was settled: one with a sheet and no size of part chosen, one with a sheet, one with
  // only a picture, one with nothing at all; and a person who already has a name
  ids.teammate = await addCharacter("Teammate", {
    partSize: null,
    description: "A tall girl with a ponytail.",
  });
  ids.coach = await addCharacter("Coach", { description: "A stern man in a tracksuit." });
  ids.student = await addCharacter("Student");
  await repo.upsert(
    projectId,
    "identityRefs",
    identityRefSchema.parse({
      id: randomUUID(),
      characterId: ids.student,
      slot: "front",
      assetId: randomUUID(),
      label: "",
      metadata: {},
      locked: false,
    }),
  );
  ids.manager = await addCharacter("Manager");
  ids.sato = await addCharacter("Coach Sato", { description: "Yumeko's coach." });
  const data = await load();
  const episodes = [...data.episodes].sort((a, b) => a.number - b.number);
  for (const [i, text] of [EP1, EP2].entries())
    expect(
      await saveScript(form({ projectSlug: slug, episodeId: episodes[i]!.id, scriptText: text })),
    ).toMatchObject({ ok: true });
});
afterEach(() => vi.restoreAllMocks());

/** The newest cast request of the project. */
async function castRequest() {
  const data = await load();
  const out = [];
  for (const e of data.episodes)
    for (const s of await repo.writing.listSessions(projectId, e.id))
      out.push(...(await repo.writing.listProposals(projectId, s.id)));
  return out
    .filter((p) => p.instruction.startsWith("Settle the supporting cast"))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]!;
}

/** Prism's answer, by group title (who each is; "extra" for no one). */
const ANSWER: Record<string, string> = {
  "E1 TEAMMATE [with Yumeko]": "Aoi Nakamura",
  "E1 COACH [with Yumeko]": "Coach Sato",
  "E1 STUDENT [with Yumeko]": "extra",
  "E1 TEAMMATE [with Sean]": "Kenji Ito",
  "E1 COACH [with Sean]": "Coach Kimura",
  "E1 TEAMMATE [with Sean and Yumeko]": "extra",
  "E1 MANAGER [with Sean and Yumeko]": "extra",
  // too big to be an extra: it comes back as a person the creator must name
  "E2 GIRL [with Yumeko]": "extra",
  "E2 TEAMMATE [with Yumeko]": "Aoi Nakamura",
};

/** Asks for the plan and stores Prism's answer; returns the review as the page builds it. */
async function plan() {
  expect(await planCast(form({ projectSlug: slug }))).toMatchObject({ ok: true });
  const request = await castRequest();
  const groups = castGroups(await load());
  expect(groups.map(castTitle).sort()).toEqual(Object.keys(ANSWER).sort());
  const claimed = (await repo.writing.claim("w", 60_000, now()))!;
  expect(claimed.id).toBe(request.id);
  const ideas = groups.map((g) => {
    const person = ANSWER[castTitle(g)]!;
    return {
      title: castTitle(g),
      detail: `Person: ${person}\nWho: Who ${person} is.\nLook: How ${person} looks.`,
    };
  });
  await repo.writing.complete(request.id, "w", {
    result: { message: "Here is the cast.", alternatives: [], ideas },
    usage: { inputTokens: 1, outputTokens: 1 },
    actualUsd: 0,
    providerCalls: 1,
    now: now(),
  });
  return { id: request.id, groups, cast: parseCastIdeas(ideas, groups) };
}

/** The review's form, as the page sends it: every person, every group's choice, names written into the scripts. */
function review(p: Awaited<ReturnType<typeof plan>>, over: Record<string, string> = {}) {
  const fields: Record<string, string> = { projectSlug: slug, proposalId: p.id, writeNames: "1" };
  for (const x of p.cast.people) {
    fields[`name_${x.key}`] = x.name;
    fields[`who_${x.key}`] = x.who;
    fields[`look_${x.key}`] = x.look;
  }
  for (const g of p.groups) fields[`g_${g.id}`] = p.cast.assign[g.id] ?? "keep";
  return form({ ...fields, ...over });
}

const GIRL = "UNNAMED 2:GIRL:YUMEKO";
/** The review as the creator leaves it: the girl named and described. */
const named = {
  [`name_${GIRL}`]: "Emma Clarke",
  [`who_${GIRL}`]: "Who Emma Clarke is.",
  [`look_${GIRL}`]: "How Emma Clarke looks.",
};

describe("applying the supporting cast", () => {
  it("a part too big to be an extra has to be named first, and until then nothing changes", async () => {
    const p = await plan();
    expect(p.cast.people.find((x) => x.key === GIRL)).toMatchObject({ name: "" });
    const before = await load();
    const r = await applyCast(review(p));
    expect(r).toMatchObject({ ok: false });
    expect(r.ok ? "" : r.error).toContain("Every person needs a name");
    const after = await load();
    expect(after.characters).toEqual(before.characters);
    expect(after.dialogueLines).toEqual(before.dialogueLines);
    expect(after.episodes.map((e) => e.scriptText)).toEqual(before.episodes.map((e) => e.scriptText));
    // a role word is not a name either
    const again = await applyCast(review(p, { [`name_${GIRL}`]: "Girl" }));
    expect(again.ok ? "" : again.error).toContain('"Girl" is a role, not a name');
    expect((await load()).dialogueLines).toEqual(before.dialogueLines);
  });

  it("each line goes to its own person by whose scene it is in, names go into the scripts line by line, and nothing with a sheet or pictures is thrown away", async () => {
    // a translation on a line whose cue has parentheses: it has to survive its cue being renamed
    const before = await load();
    const offstage = before.dialogueLines.find((l) => l.originalText === "Thanks, captain.")!;
    await repo.upsert(
      projectId,
      "dialogueLines",
      dialogueLineSchema.parse({ ...offstage, translation: "ありがとう、キャプテン。" }),
    );
    const p = await plan();
    const r = await applyCast(review(p, { ...named, "takes_AOI NAKAMURA": ids.teammate }));
    expect(r).toMatchObject({ ok: true });
    const message = r.ok ? (r.message ?? "") : "";
    expect(message).toContain("Added Coach Kimura, Kenji Ito, Emma Clarke.");
    expect(message).toContain("Teammate is now Aoi Nakamura (sheet and pictures kept).");
    expect(message).toContain("Manager had no lines left and went to the Trash (kept there for 30 days).");
    expect(message).toContain("Coach has no lines left and was kept as it is");
    expect(message).toContain("1 line chosen as an extra stays with Student (kept, not moved to the Trash).");

    const data = await load();
    const all = await everyCharacter();
    const byName = (name: string) => all.find((c) => c.name === name)!;
    // the role is the person now: same Character, its sheet kept, a supporting part (not a lead by default)
    expect(byName("Aoi Nakamura")).toMatchObject({
      id: ids.teammate,
      description: "A tall girl with a ponytail.",
      physicalDescription: "How Aoi Nakamura looks.",
      partSize: "supporting",
    });
    expect(all.some((c) => c.name === "Teammate")).toBe(false);
    for (const name of ["Kenji Ito", "Coach Kimura", "Emma Clarke"])
      expect(byName(name)).toMatchObject({
        partSize: "supporting",
        description: `Who ${name} is.`,
        physicalDescription: `How ${name} looks.`,
      });
    // only the role with nothing written and no pictures went to the Trash
    expect(all.find((c) => c.id === ids.manager)!.trashedAt).toBeTruthy();
    for (const id of [ids.coach, ids.student, ids.sato, ids.sean, ids.yumeko])
      expect(all.find((c) => c.id === id)!.trashedAt ?? null).toBeNull();
    expect(byName("Coach")).toMatchObject({ description: "A stern man in a tracksuit." });

    // who speaks each line now
    const who = (text: string) => {
      const l = data.dialogueLines.find((x) => x.originalText === text)!;
      return l.characterId ? all.find((c) => c.id === l.characterId)!.name : null;
    };
    expect(who("Always.")).toBe("Aoi Nakamura");
    expect(who("Let's run it again.")).toBe("Aoi Nakamura");
    expect(who("Thanks, captain.")).toBe("Kenji Ito");
    expect(who("Too slow.")).toBe("Coach Sato");
    expect(who("Again.")).toBe("Coach Kimura");
    expect(who("Lock up when you leave.")).toBe("Aoi Nakamura");
    expect(who("Answer 1.")).toBe("Emma Clarke");
    expect(data.dialogueLines.filter((l) => l.characterId === byName("Emma Clarke").id)).toHaveLength(
      GIRL_LINES,
    );
    // an extra is no one, even though people in the same Episode share its cue; a role that stays keeps its extra
    expect(who("Good luck, both of you.")).toBeNull();
    expect(who("Benches, please.")).toBeNull();
    expect(who("Go, Yumeko!")).toBe("Student");
    expect(data.dialogueLines.some((l) => l.characterId === ids.coach)).toBe(false);

    // every line is the same line as before: its id, and its translation, are kept
    expect(data.dialogueLines.map((l) => l.id).sort()).toEqual(before.dialogueLines.map((l) => l.id).sort());
    expect(data.dialogueLines.find((l) => l.id === offstage.id)).toMatchObject({
      speakerLabel: "KENJI ITO (O.S.)",
      translation: "ありがとう、キャプテン。",
    });

    // the scripts: each cue is its own line's person, parentheses kept; nothing else changed
    const [one, two] = [...data.episodes].sort((a, b) => a.number - b.number).map((e) => e.scriptText);
    expect(one).toBe(
      EP1.replace("TEAMMATE\nAlways.", "AOI NAKAMURA\nAlways.")
        .replace("TEAMMATE (CONT'D)\nLet's", "AOI NAKAMURA (CONT'D)\nLet's")
        .replace("COACH\nToo slow.", "COACH SATO\nToo slow.")
        .replace("TEAMMATE (O.S.)\nThanks", "KENJI ITO (O.S.)\nThanks")
        .replace("COACH\nAgain.", "COACH KIMURA\nAgain."),
    );
    expect(two).toBe(
      EP2.replaceAll("GIRL\n", "EMMA CLARKE\n").replace("TEAMMATE (O.S.)", "AOI NAKAMURA (O.S.)"),
    );
    // who they are is in the Bible, once; someone who already had a sheet is not written again
    for (const name of ["Aoi Nakamura", "Kenji Ito", "Coach Kimura", "Emma Clarke"])
      expect(data.bible.canonFacts.filter((f) => f.startsWith(`${name}: `))).toEqual([
        `${name}: Who ${name} is.`,
      ]);
    expect(data.bible.canonFacts.some((f) => f.startsWith("Coach Sato:"))).toBe(false);
    // the plan is closed, and what is left open is only what was left to no one
    expect((await castRequest()).status).toBe("rejected");
    expect(
      castGroups(data)
        .filter((g) => !g.characterId)
        .map(castTitle),
    ).toEqual(["E1 MANAGER [with Sean and Yumeko]", "E1 TEAMMATE [with Sean and Yumeko]"]);
  });

  it("two people given the same name are one person, and the role that becomes them is not made twice", async () => {
    const p = await plan();
    // the creator decides both sides' teammate is Kenji; the role's sheet goes to him
    const r = await applyCast(
      review(p, { ...named, "name_AOI NAKAMURA": "Kenji Ito", "takes_KENJI ITO": ids.teammate }),
    );
    expect(r).toMatchObject({ ok: true });
    expect(r.ok ? r.message : "").toContain("Teammate is now Kenji Ito (sheet and pictures kept).");
    expect(r.ok ? r.message : "").toContain("Added Coach Kimura, Emma Clarke.");
    const data = await load();
    const all = await everyCharacter();
    expect(all.filter((c) => c.name === "Kenji Ito").map((c) => c.id)).toEqual([ids.teammate]);
    expect(all.some((c) => c.name === "Aoi Nakamura" || c.name === "Teammate")).toBe(false);
    for (const text of ["Always.", "Thanks, captain.", "Lock up when you leave."])
      expect(data.dialogueLines.find((l) => l.originalText === text)!.characterId).toBe(ids.teammate);
  });

  it("a role with a sheet goes to the Trash only when the creator says so; stopped half way, applying again finishes it", async () => {
    const p = await plan();
    const chosen = { ...named, "takes_AOI NAKAMURA": ids.teammate, [`trash_${ids.coach}`]: "1" };
    // the second Episode's script cannot be written the first time
    const record = repo.writing.recordRevision.bind(repo.writing);
    let calls = 0;
    vi.spyOn(repo.writing, "recordRevision").mockImplementation(async (revision) => {
      if (++calls === 2) throw new Error("connection lost");
      return record(revision);
    });
    const first = await applyCast(review(p, chosen));
    expect(first).toMatchObject({ ok: false });
    let data = await load();
    const texts = () => [...data.episodes].sort((a, b) => a.number - b.number).map((e) => e.scriptText);
    expect(texts()[0]).toContain("AOI NAKAMURA\nAlways.");
    expect(texts()[1]).toBe(EP2);
    expect((await castRequest()).status).toBe("ready");

    // the review as the page shows it now, applied again
    const groups = castGroups(data);
    const again = { id: p.id, groups, cast: parseCastIdeas((await castRequest()).result!.ideas, groups) };
    const second = await applyCast(review(again, chosen));
    expect(second).toMatchObject({ ok: true });
    data = await load();
    expect(texts()[1]).toBe(
      EP2.replaceAll("GIRL\n", "EMMA CLARKE\n").replace("TEAMMATE (O.S.)", "AOI NAKAMURA (O.S.)"),
    );
    const all = await everyCharacter();
    // no one was made twice
    for (const name of ["Aoi Nakamura", "Kenji Ito", "Coach Kimura", "Emma Clarke"])
      expect(all.filter((c) => c.name === name)).toHaveLength(1);
    expect(
      data.dialogueLines.filter((l) => l.characterId === all.find((c) => c.name === "Emma Clarke")!.id),
    ).toHaveLength(GIRL_LINES);
    // the coach was sent to the Trash by choice, with its sheet as it was (it can be restored from there)
    expect(all.find((c) => c.id === ids.coach)).toMatchObject({
      name: "Coach",
      description: "A stern man in a tracksuit.",
    });
    expect(all.find((c) => c.id === ids.coach)!.trashedAt).toBeTruthy();
    expect(all.find((c) => c.id === ids.student)!.trashedAt ?? null).toBeNull();
    expect((await castRequest()).status).toBe("rejected");
  });
});
