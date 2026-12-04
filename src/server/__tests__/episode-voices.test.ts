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
  /** one engine for the whole test (a fake numbers its voices per engine), made again when the settings change */
  registry: null as null | { key: string; value: unknown },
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
    getRegistry: () => {
      const key = JSON.stringify(world.env);
      if (world.registry?.key !== key) world.registry = { key, value: create(world.env, read(world.env)) };
      return world.registry.value;
    },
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
import { cloneVoice, designVoice, keepVoice, recordLines, sameVoiceAs } from "../episode-voice-actions";
import { getRegistry } from "@/server/generation";
import { visualRoleOf } from "@/domain/visual-bible";
import { previewUrl } from "@/lib/utils";
import { FakeElevenLabsTransport } from "@/generation/providers/elevenlabs/fake-transport";
import { ElevenLabsTransportError } from "@/generation/providers/elevenlabs/transport";
import { autoUseVoices, episodeVoicesState, type EpisodeVoiceSpeaker } from "../episode-voices";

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
    registry: getRegistry() as ReturnType<typeof createRegistry>,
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
  world.registry = null;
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
    // what waits is on the server, shown as such, and recorded by the worker alone (no second request)
    if (r.waiting.length) {
      ({ state } = await page());
      for (const id of r.waiting) expect(state.lines.find((x) => x.id === id)).toMatchObject({ waiting: true });
    }
    for (let i = 0; i < 6; i++) await work();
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

  it("an extra (a part like Teammate) gets a voice of its own in each scene, numbered, or the same voice for free", async () => {
    // two of the episode's lines, in different scenes, are said by a "Teammate"
    let { data, state } = await page();
    const episodeId = data.episodes[0]!.id;
    const sceneOf = new Map(data.dialogueLines.map((l) => [l.id, l.sceneId]));
    const first = state.lines[0]!;
    const second = state.lines.find((l) => sceneOf.get(l.id) !== sceneOf.get(first.id))!;
    expect(second).toBeDefined();
    const teammate = { ...data.characters[0]!, id: crypto.randomUUID(), name: "Teammate", partSize: null };
    await repo.upsert(data.project.id, "characters", teammate);
    for (const id of [first.id, second.id]) {
      const dl = data.dialogueLines.find((l) => l.id === id)!;
      await repo.upsert(data.project.id, "dialogueLines", { ...dl, characterId: teammate.id });
    }
    ({ data, state } = await page());
    const extras = state.speakers.filter((s) => s.characterId === teammate.id);
    expect(extras.map((s) => s.name)).toEqual(["Teammate 1", "Teammate 2"]);
    expect(extras.map((s) => s.sceneId)).toEqual([sceneOf.get(first.id), sceneOf.get(second.id)]);
    expect(extras.every((s) => s.lineCount === 1 && s.sameAs.length === 0)).toBe(true);
    expect(state.lines.find((l) => l.id === second.id)!.speaker).toBe("Teammate 2");
    const [one, two] = extras as [(typeof extras)[0], (typeof extras)[0]];
    const as = (s: typeof one) => ({ episodeId, characterId: teammate.id, sceneId: s.sceneId! });

    // an extra's form must say which one it is
    expect(
      await designVoice(
        form({ episodeId, characterId: teammate.id, description: "A boy.", confirmedTotalUsd: "1" }),
      ),
    ).toMatchObject({ ok: false, error: expect.stringContaining("Choose which Teammate") });
    // Teammate 1 gets a voice; Teammate 2 still has none
    expect(
      await designVoice(form({ ...as(one), description: "A teenage boy.", confirmedTotalUsd: "1" })),
    ).toMatchObject({ ok: true });
    await work();
    ({ state } = await page());
    const sample = state.speakers.find((s) => s.key === one.key)!.samples[0]!;
    expect(state.speakers.find((s) => s.key === two.key)!.samples).toEqual([]);
    // a sample of Teammate 1 cannot be kept as Teammate 2's voice
    expect(
      await keepVoice(form({ ...as(two), attemptId: sample.attemptId, assetId: sample.assetId })),
    ).toMatchObject({ ok: false });
    await keepVoice(form({ ...as(one), attemptId: sample.attemptId, assetId: sample.assetId }));
    await work();
    ({ data, state } = await page());
    const voiceOne = state.speakers.find((s) => s.key === one.key)!.voice!.voiceId;
    expect(voiceOne).toMatch(/^fake-voice-/);
    expect(state.speakers.find((s) => s.key === two.key)!.voice).toBeNull();
    expect(state.lines.find((l) => l.id === first.id)!.usd).not.toBeNull();
    expect(state.lines.find((l) => l.id === second.id)!.usd).toBeNull();
    expect(data.voiceProfiles.find((p) => p.characterId === teammate.id)).toMatchObject({
      sceneId: one.sceneId,
    });

    // Teammate 2 sounds like Teammate 1: copied, nothing made
    expect(state.speakers.find((s) => s.key === two.key)!.sameAs).toEqual([
      { key: one.key, name: "Teammate 1" },
    ]);
    const attemptsBefore = (await repo.generation.listVoiceAttempts(data.project.id)).length;
    expect(await sameVoiceAs(form({ ...as(two), fromSceneId: one.sceneId! }))).toMatchObject({ ok: true });
    ({ data, state } = await page());
    expect(state.speakers.find((s) => s.key === two.key)!.voice!.voiceId).toBe(voiceOne);
    expect((await repo.generation.listVoiceAttempts(data.project.id)).length).toBe(attemptsBefore);
    // each line is recorded in its own scene's voice
    await recordLines(form({ episodeId, lineIds: `${first.id},${second.id}`, confirmedTotalUsd: "1" }));
    await work();
    ({ data } = await page());
    const voiced = (await repo.generation.listVoiceAttempts(data.project.id)).filter(
      (v) => v.attempt.dialogueLineId === first.id || v.attempt.dialogueLineId === second.id,
    );
    expect(voiced).toHaveLength(2);
    expect(
      data.takes.filter((x) => [first.id, second.id].includes(x.dialogueLineId) && x.selected),
    ).toHaveLength(2);

    // Teammate 1 is given a new voice: Teammate 2 keeps the copy until given one of its own
    ({ state } = await page());
    await designVoice(form({ ...as(one), description: "A deeper boy.", confirmedTotalUsd: "1" }));
    await work();
    ({ state } = await page());
    const again = state.speakers.find((s) => s.key === one.key)!.samples[0]!;
    await keepVoice(form({ ...as(one), attemptId: again.attemptId, assetId: again.assetId }));
    await work();
    ({ state } = await page());
    expect(state.speakers.find((s) => s.key === one.key)!.voice!.voiceId).not.toBe(voiceOne);
    expect(state.speakers.find((s) => s.key === two.key)!.voice!.voiceId).toBe(voiceOne);
  });

  it("a voice copied onto an extra is never put back by an older kept voice of that extra", async () => {
    const { data } = await page();
    let { state } = await page();
    const episodeId = data.episodes[0]!.id;
    const sceneOf = new Map(data.dialogueLines.map((l) => [l.id, l.sceneId]));
    const first = state.lines[0]!;
    const second = state.lines.find((l) => sceneOf.get(l.id) !== sceneOf.get(first.id))!;
    const student = { ...data.characters[0]!, id: crypto.randomUUID(), name: "Student", partSize: null };
    await repo.upsert(data.project.id, "characters", student);
    for (const id of [first.id, second.id]) {
      const dl = data.dialogueLines.find((l) => l.id === id)!;
      await repo.upsert(data.project.id, "dialogueLines", { ...dl, characterId: student.id });
    }
    ({ state } = await page());
    const [one, two] = state.speakers.filter((s) => s.characterId === student.id) as [
      EpisodeVoiceSpeaker,
      EpisodeVoiceSpeaker,
    ];
    const as = (s: EpisodeVoiceSpeaker) => ({ episodeId, characterId: student.id, sceneId: s.sceneId! });
    // both get a voice of their own
    for (const s of [one, two]) {
      await designVoice(form({ ...as(s), description: "A boy.", confirmedTotalUsd: "1" }));
      await work();
      ({ state } = await page());
      const x = state.speakers.find((y) => y.key === s.key)!.samples[0]!;
      await keepVoice(form({ ...as(s), attemptId: x.attemptId, assetId: x.assetId }));
      await work();
    }
    ({ state } = await page());
    const voiceOne = state.speakers.find((s) => s.key === one.key)!.voice!.voiceId;
    expect(state.speakers.find((s) => s.key === two.key)!.voice!.voiceId).not.toBe(voiceOne);
    // Student 2 is then given Student 1's voice, and stays so however often the page is read
    await sameVoiceAs(form({ ...as(two), fromSceneId: one.sceneId! }));
    for (let i = 0; i < 2; i++) {
      ({ state } = await page());
      expect(state.speakers.find((s) => s.key === two.key)!.voice!.voiceId).toBe(voiceOne);
    }
    // a Character with a name (not an extra) has one voice and no "same voice as"
    expect(
      state.speakers.filter((s) => s.characterId !== student.id).every((s) => !s.sceneId && !s.sameAs.length),
    ).toBe(true);
  });

  it("a voice description ElevenLabs turns down is explained in plain words, not as a key problem", async () => {
    const { data, state } = await page();
    const episodeId = data.episodes[0]!.id;
    const speaker = state.speakers.find((s) => !s.sceneId)!;
    // the fake engine answers the next request as ElevenLabs answered Student's descriptions: HTTP 403
    const adapter = getRegistry().adapter("elevenlabs") as unknown as {
      transportFactory: (key: string) => Promise<FakeElevenLabsTransport> | FakeElevenLabsTransport;
    };
    const fake = await adapter.transportFactory("");
    fake.failures.push(
      new ElevenLabsTransportError(403, "http_403", "Not allowed.", false, "voice_not_allowed"),
    );
    await designVoice(
      form({
        episodeId,
        characterId: speaker.characterId,
        description: "A Japanese high-school-aged student with a youthful face.",
        confirmedTotalUsd: "1",
      }),
    );
    await work();
    const after = (await page()).state.speakers.find((s) => s.key === speaker.key)!;
    expect(after.failed).toMatch(
      /^ElevenLabs turned this voice description down\. It does not make voices that sound like children or minors/,
    );
    expect(after.failed).not.toMatch(/authenticate/);
    // the words turned down are not offered again: the box goes back to the description written from the Character
    expect(after.description).not.toContain("youthful");
    expect(after.description).toBe(speaker.description);
    // designing again (described as the adult voice that plays the part) works
    await designVoice(
      form({
        episodeId,
        characterId: speaker.characterId,
        description: "A young man in his early twenties, bright and casual.",
        confirmedTotalUsd: "1",
      }),
    );
    await work();
    const again = (await page()).state.speakers.find((s) => s.key === speaker.key)!;
    expect([again.failed, again.samples.length]).toEqual([null, 3]);
  });

  it("shows each speaker's picture (who the voice is for) and links to the character", async () => {
    // one speaker's character gets two stored pictures: another view, then its canonical identity
    const before = await page();
    const who = before.state.speakers[0]!.characterId;
    const images = before.data.assets.filter((x) => x.type === "image").slice(0, 2);
    expect(images).toHaveLength(2);
    for (const x of images)
      await repo.upsert(before.data.project.id, "assets", { ...x, objectPath: `test/${x.id}.png` });
    await repo.upsert(before.data.project.id, "identityRefs", {
      id: crypto.randomUUID(),
      characterId: who,
      slot: "additional",
      assetId: images[0]!.id,
      label: "Another view",
      metadata: {},
      locked: false,
    });
    for (const r of before.data.identityRefs.filter(
      (r) => r.characterId === who && visualRoleOf(r) === "canonical",
    ))
      await repo.upsert(before.data.project.id, "identityRefs", { ...r, metadata: {} });
    await repo.upsert(before.data.project.id, "identityRefs", {
      id: crypto.randomUUID(),
      characterId: who,
      slot: "additional",
      assetId: images[1]!.id,
      label: "Canonical identity",
      metadata: { visualRole: "canonical", source: "visual_bible" },
      locked: false,
    });
    const { data, state } = await page();
    expect(state.speakers.find((s) => s.characterId === who)!.pictureUrl).toBe(
      `/api/assets/${images[1]!.id}/preview`,
    );
    const assets = new Map(data.assets.map((x) => [x.id, x]));
    let withPicture = 0;
    for (const s of state.speakers) {
      expect(s.characterHref).toBe(`/projects/${data.project.slug}/characters/${s.characterId}`);
      // the character's pictures that can be shown
      const shown = data.identityRefs.filter(
        (r) => r.characterId === s.characterId && !!r.assetId && !!previewUrl(assets.get(r.assetId)),
      );
      const canonical = shown.find((r) => visualRoleOf(r) === "canonical");
      if (canonical) {
        // the canonical identity is the picture shown
        expect(s.pictureUrl).toBe(previewUrl(assets.get(canonical.assetId!)));
        withPicture++;
      } else if (shown.length === 0) expect(s.pictureUrl).toBeNull();
      else expect(s.pictureUrl).not.toBeNull();
    }
    expect(withPicture).toBeGreaterThan(0);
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
