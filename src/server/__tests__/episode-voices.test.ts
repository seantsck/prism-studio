import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "@/data/memory-repository";
import { readGenerationConfig } from "@/generation/config";
import { createRegistry } from "@/generation/registry";
import { LocalDiskSink } from "@/generation/sink";
import { GenerationWorker } from "@/generation/worker";

/**
 * Voices for every line through the REAL actions, queue and worker, with the local ElevenLabs fake (keyless, test tones,
 * never the network): design a speaker's voice, keep a sample, record the lines, and see them become chosen takes.
 */
vi.setConfig({ testTimeout: 90_000 });
const world = vi.hoisted(() => ({
  repo: null as unknown,
  root: "",
  env: {
    NODE_ENV: "test",
    PRISM_STUDIO_GENERATION_PROVIDERS: "elevenlabs",
    PRISM_STUDIO_ELEVENLABS_FAKE: "1",
    PRISM_STUDIO_ALLOW_PAID_GENERATION: "true",
    PRISM_STUDIO_MAX_GENERATION_USD: "2",
    PRISM_STUDIO_GENERATION_MAX_SUBMITS_PER_MINUTE: "200",
    PRISM_STUDIO_GENERATION_MAX_ACTIVE_PER_PROJECT: "3",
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
      const data = await (world.repo as MemoryRepository).loadProject(slug);
      if (!data) throw new UserFacingError("That project no longer exists.");
      return data;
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
vi.mock("@/server/storage", () => ({
  // uploads go where the worker reads its inputs from (the same local folder)
  getUploadStorage: async () => {
    const { LocalDiskSink: Sink } = await import("@/generation/sink");
    return new Sink(world.root);
  },
  storageForAsset: async () => null,
  checksum: (b: Uint8Array) => createHash("sha256").update(b).digest("hex"),
}));

import { toneWav } from "@/generation/providers/elevenlabs/fake-transport";
import { cloneVoice, designVoice, keepVoice, recordLines } from "../episode-voice-actions";
import { autoUseVoices, episodeVoicesState } from "../episode-voices";

const SLUG = "ojousama";
const sinkRoot = mkdtempSync(path.join(tmpdir(), "prism-episode-voices-"));
afterAll(() => rmSync(sinkRoot, { recursive: true, force: true }));
let repo: MemoryRepository;
let t = Date.now();
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries({ projectSlug: SLUG, ...fields })) f.set(k, v);
  return f;
};
const page = async () => {
  const data = await autoUseVoices((await repo.loadProject(SLUG))!);
  return { data, state: await episodeVoicesState(data, data.episodes[0]!) };
};
async function work(ticks = 6) {
  const config = readGenerationConfig(world.env);
  const worker = new GenerationWorker({
    store: repo.generation,
    registry: createRegistry(world.env, config),
    sink: new LocalDiskSink(sinkRoot),
    config,
    logger: { info() {}, warn() {}, error() {} },
    clock: () => new Date(t),
  });
  t = Math.max(t, Date.now() + 1000);
  for (let i = 0; i < ticks; i++) {
    await worker.tick(5);
    t += 2000;
  }
}

beforeEach(async () => {
  repo = new MemoryRepository();
  world.repo = repo;
  world.root = sinkRoot;
  // the seed's lines start with no recording, so every one is to be recorded here
  const data = (await repo.loadProject(SLUG))!;
  await repo.upsertMany(
    data.project.id,
    "takes",
    data.takes.map((x) => ({ ...x, archived: true, selected: false })),
  );
});

describe("voices for every line", () => {
  it("designs a voice, keeps a sample, records every line, and each recording becomes its line's chosen take", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    let { data, state } = await page();
    const episodeId = data.episodes[0]!.id;
    expect(state.available).toEqual({ ok: true });
    expect(state.lines.length).toBeGreaterThan(0);
    expect(state.lines.every((l) => !l.take && l.usd == null)).toBe(true);
    const speaker = state.speakers.find((s) => s.sampleText)!;
    expect(speaker.voice).toBeNull();

    // an unconfirmed price starts nothing
    const refused = await designVoice(
      form({ episodeId, characterId: speaker.characterId, description: "A calm voice." }),
    );
    expect(refused).toMatchObject({ ok: false });
    expect(
      (await page()).state.speakers.find((s) => s.characterId === speaker.characterId)!.working,
    ).toBeNull();

    expect(
      await designVoice(
        form({
          episodeId,
          characterId: speaker.characterId,
          description: "A calm voice.",
          confirmedTotalUsd: String(speaker.designUsd),
        }),
      ),
    ).toMatchObject({ ok: true });
    ({ state } = await page());
    expect(state.speakers.find((s) => s.characterId === speaker.characterId)!.working).toBe("designing");
    await work();
    ({ state } = await page());
    const designed = state.speakers.find((s) => s.characterId === speaker.characterId)!;
    expect(designed.samples).toHaveLength(3);
    expect(designed.description).toBe("A calm voice.");
    // a voice is never shown among the Character's pictures
    const images = await repo.generation.listSubjectImageAttempts({
      kind: "character",
      characterId: speaker.characterId,
    });
    expect(images.filter((v) => v.attempt.modality === "audio")).toEqual([]);
    expect(
      (await repo.generation.listProjectSubjectImageAttempts(data.project.id)).some(
        (v) => v.attempt.modality === "audio",
      ),
    ).toBe(false);
    expect((await repo.generation.listVoiceAttempts(data.project.id)).length).toBe(1);

    expect(
      await keepVoice(
        form({
          characterId: speaker.characterId,
          attemptId: designed.samples[1]!.attemptId,
          assetId: designed.samples[1]!.assetId,
        }),
      ),
    ).toMatchObject({ ok: true });
    await work();
    ({ data, state } = await page());
    const kept = state.speakers.find((s) => s.characterId === speaker.characterId)!;
    expect(kept.voice?.voiceId).toMatch(/^fake-voice-/);
    expect(kept.samples).toEqual([]);
    expect(data.voiceProfiles.find((p) => p.characterId === speaker.characterId)).toMatchObject({
      provider: "elevenlabs",
      description: "A calm voice.",
    });

    const mine = state.lines.filter((l) => l.characterId === speaker.characterId);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((l) => l.usd != null && l.usd > 0)).toBe(true);
    const total = mine.reduce((s, l) => s + l.usd!, 0);
    // the price must cover the lines
    expect(
      await recordLines(
        form({ episodeId, lineIds: mine.map((l) => l.id).join(","), confirmedTotalUsd: String(total / 2) }),
      ),
    ).toMatchObject({ ok: false });
    const r = (await recordLines(
      form({ episodeId, lineIds: mine.map((l) => l.id).join(","), confirmedTotalUsd: total.toFixed(4) }),
    )) as { started: string[]; waiting: string[] };
    expect(r.started.length + r.waiting.length).toBe(mine.length);
    expect(r.started.length).toBeLessThanOrEqual(3);
    // a line already being recorded is not recorded twice (nor kept waiting for it)
    const again = (await recordLines(
      form({ episodeId, lineIds: r.started.join(","), confirmedTotalUsd: total.toFixed(4) }),
    )) as { started: string[]; waiting: string[] };
    expect([...again.started, ...again.waiting]).toEqual([]);
    await work();
    if (r.waiting.length) {
      await recordLines(
        form({ episodeId, lineIds: r.waiting.join(","), confirmedTotalUsd: total.toFixed(4) }),
      );
      await work(12);
    }
    ({ data, state } = await page());
    for (const l of state.lines.filter((x) => x.characterId === speaker.characterId)) {
      expect(l.take).toMatchObject({ generated: true });
      const take = data.takes.find((x) => x.id === l.take!.id)!;
      expect(take).toMatchObject({
        sourceType: "generated_voice",
        selected: true,
        durationSource: "server_metadata",
      });
      expect(take.durationMs).toBeGreaterThan(0);
    }
    // reading the page again makes no second take
    const count = (await page()).data.takes.filter((x) => !x.archived).length;
    expect((await page()).data.takes.filter((x) => !x.archived).length).toBe(count);

    // Record again: a new take, chosen in place of the first
    const one = state.lines.find((l) => l.characterId === speaker.characterId)!;
    await recordLines(form({ episodeId, lineIds: one.id, again: "1", confirmedTotalUsd: String(one.usd) }));
    await work();
    ({ data } = await page());
    const takes = data.takes.filter((x) => x.dialogueLineId === one.id && !x.archived);
    expect(takes).toHaveLength(2);
    expect(takes.filter((x) => x.selected).map((x) => x.takeNumber)).toEqual([
      Math.max(...takes.map((x) => x.takeNumber)),
    ]);

    // nothing reached the network
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("a line whose text changed after it was spoken does not get that recording", async () => {
    let { data, state } = await page();
    const episodeId = data.episodes[0]!.id;
    const speaker = state.speakers.find((s) => s.sampleText)!;
    await designVoice(
      form({ episodeId, characterId: speaker.characterId, description: "A voice.", confirmedTotalUsd: "1" }),
    );
    await work();
    ({ state } = await page());
    const s = state.speakers.find((x) => x.characterId === speaker.characterId)!.samples[0]!;
    await keepVoice(form({ characterId: speaker.characterId, attemptId: s.attemptId, assetId: s.assetId }));
    await work();
    ({ state } = await page());
    const line = state.lines.find((l) => l.characterId === speaker.characterId)!;
    await recordLines(form({ episodeId, lineIds: line.id, confirmedTotalUsd: "1" }));
    await work();
    // the script is edited before the page is read again
    const raw = (await repo.loadProject(SLUG))!;
    const dl = raw.dialogueLines.find((l) => l.id === line.id)!;
    await repo.upsert(raw.project.id, "dialogueLines", {
      ...dl,
      originalText: `${dl.originalText} (changed)`,
    });
    ({ data } = await page());
    expect(data.takes.filter((x) => x.dialogueLineId === line.id && !x.archived)).toEqual([]);
  });

  it("copies a speaker's voice from the creator's own recording, only with their word that they may", async () => {
    let { data, state } = await page();
    const episodeId = data.episodes[0]!.id;
    const speaker = state.speakers[0]!;
    const file = (seconds: number) =>
      new File([Buffer.from(toneWav(seconds, 220))], "memo.wav", { type: "audio/wav" });
    const f = (fields: Record<string, string>, rec: File | null) => {
      const x = form({ characterId: speaker.characterId, ...fields });
      if (rec) x.set("recording", rec);
      return x;
    };
    // no word, no voice; too short, no voice
    expect(await cloneVoice(f({}, file(20)))).toMatchObject({
      ok: false,
      error: expect.stringContaining("permission"),
    });
    expect(await cloneVoice(f({ consent: "1" }, null))).toMatchObject({ ok: false });
    expect(await cloneVoice(f({ consent: "1" }, file(3)))).toMatchObject({
      ok: false,
      error: expect.stringContaining("shorter than 10 seconds"),
    });
    expect(await cloneVoice(f({ consent: "1" }, file(20)))).toMatchObject({ ok: true });
    ({ state } = await page());
    expect(state.speakers.find((s) => s.characterId === speaker.characterId)!.working).toBe("cloning");
    await work();
    ({ data, state } = await page());
    const s1 = state.speakers.find((s) => s.characterId === speaker.characterId)!;
    expect(s1.voice).toMatchObject({ own: true });
    expect(s1.voice!.voiceId).toMatch(/^fake-clone-/);
    // the recording is the voice's sample, and the lines can now be recorded in it
    const recording = data.assets.find((a) => a.tags.includes("own-recording"))!;
    expect(data.voiceProfiles.find((p) => p.characterId === speaker.characterId)!.sampleAssetIds[0]).not.toBe(
      undefined,
    );
    expect(recording.purpose).toBe("reference_audio");
    expect(state.lines.filter((l) => l.characterId === speaker.characterId).every((l) => l.usd != null)).toBe(
      true,
    );
    void episodeId;
  });

  it("says why voices cannot be made where ElevenLabs is not set up", async () => {
    const before = { ...world.env };
    world.env.PRISM_STUDIO_ELEVENLABS_FAKE = "";
    try {
      const { state } = await page();
      expect(state.available).toEqual({
        ok: false,
        reason: "Voices are not set up on this server yet (the ElevenLabs key is missing).",
      });
      world.env.PRISM_STUDIO_GENERATION_PROVIDERS = "mock";
      expect((await page()).state.available).toMatchObject({
        ok: false,
        reason: expect.stringContaining("not switched on"),
      });
    } finally {
      Object.assign(world.env, before);
    }
  });
});
