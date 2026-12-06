import { describe, expect, it } from "vitest";
import { GenerationProviderError } from "@/domain/generation/errors";
import { generationRequestSchema, type GenerationRequest } from "@/domain/generation/schemas";
import { dialogueTimelineOf } from "../lipsync-submission";
import type { ProviderContext, ProviderJobRef } from "../provider";
import { SyncLabsProvider, syncState } from "../providers/sync/adapter";
import { SYNC_CLIP_OPTION, SYNC_SECRET_ENV } from "../providers/sync/config";
import { HttpSyncTransport } from "../providers/sync/http-transport";
import { SyncTransportError, type SyncGeneration, type SyncTransport } from "../providers/sync/transport";

const CLIP = "11111111-1111-4111-8111-111111111111";
const TAKE1 = "22222222-2222-4222-8222-222222222222";
const TAKE2 = "33333333-3333-4333-8333-333333333333";
const KEY = "sync-test-key-not-real";

const request = (over: Partial<GenerationRequest> = {}): GenerationRequest =>
  generationRequestSchema.parse({
    schemaVersion: 1,
    modality: "lip_sync",
    purpose: "animate_production_frame",
    provider: "sync",
    modelId: "lipsync-2",
    prompt: { positive: "", negative: "" },
    durationMs: 6000,
    resolution: null,
    aspectRatio: null,
    fps: null,
    seed: null,
    references: [],
    startFrameAssetId: null,
    endFrameAssetId: null,
    audioAssetIds: [],
    audioTimeline: {
      durationMs: 6000,
      placements: [
        { assetId: TAKE1, atMs: 500, durationMs: 1800 },
        { assetId: TAKE2, atMs: 3000, durationMs: 1200 },
      ],
    },
    providerOptions: { [SYNC_CLIP_OPTION]: CLIP },
    idempotencyKey: "lipsync-attempt/with:odd chars",
    ...over,
  });

class FakeSync implements SyncTransport {
  uploads: Array<{ mime: string; filename: string; size: number }> = [];
  created: Array<{ body: Record<string, unknown>; key: string }> = [];
  next: SyncGeneration = { id: "gen-1", status: "PENDING", outputUrl: null, outputDurationSeconds: null, error: null, errorCode: null };
  fail: SyncTransportError | null = null;
  async upload(file: { bytes: Uint8Array; mime: string; filename: string }) {
    this.uploads.push({ mime: file.mime, filename: file.filename, size: file.bytes.byteLength });
    return `https://assets.sync.so/uploads/${file.filename}`;
  }
  async create(body: Record<string, unknown>, key: string) {
    if (this.fail) throw this.fail;
    this.created.push({ body, key });
    return this.next;
  }
  async get() {
    if (this.fail) throw this.fail;
    return this.next;
  }
}

const ctx = (signed: boolean): ProviderContext => ({
  now: () => new Date("2026-12-06T00:00:00Z"),
  assets: {
    read: async (id) =>
      id === CLIP
        ? { bytes: new Uint8Array(10), mime: "video/mp4", filename: "clip.mp4" }
        : { bytes: new Uint8Array(4), mime: "audio/mpeg", filename: `${id}.mp3` },
    ...(signed ? { signedUrl: async (id: string) => `https://storage.example/${id}?token=secret` } : {}),
  },
});

const ref: ProviderJobRef = { providerJobId: "gen-1", model: "lipsync-2", pollCount: 0, submittedAt: null, idempotencyKey: "k" };

function provider(fake: FakeSync, placements: unknown[] = []) {
  return new SyncLabsProvider({
    env: { [SYNC_SECRET_ENV]: KEY },
    transportFactory: () => fake,
    dialogueTrack: async (p, durationMs) => {
      placements.push({ count: p.length, at: p.map((x) => x.atMs), durationMs });
      return { bytes: new Uint8Array(48), mime: "audio/wav" };
    },
  });
}

describe("lip sync on the clip: the Sync Labs adapter", () => {
  it("sends the clip by its private link and the lines as one uploaded track, keeping the clip's length", async () => {
    const fake = new FakeSync();
    const placed: unknown[] = [];
    const sub = await provider(fake, placed).submit(request(), { version: 1, sections: [] }, ctx(true));
    expect(sub.providerJobId).toBe("gen-1");
    expect(placed).toEqual([{ count: 2, at: [500, 3000], durationMs: 6000 }]);
    expect(fake.uploads).toEqual([{ mime: "audio/wav", filename: "lines.wav", size: 48 }]);
    const { body, key } = fake.created[0]!;
    expect(body.model).toBe("lipsync-2");
    expect(body.input).toEqual([
      { type: "video", url: `https://storage.example/${CLIP}?token=secret` },
      { type: "audio", url: "https://assets.sync.so/uploads/lines.wav" },
    ]);
    expect((body.options as Record<string, unknown>).sync_mode).toBe("cut_off");
    expect(key).toMatch(/^[A-Za-z0-9._~-]+$/);
  });

  it("uploads the clip itself when storage cannot issue a link", async () => {
    const fake = new FakeSync();
    await provider(fake).submit(request(), { version: 1, sections: [] }, ctx(false));
    expect(fake.uploads.map((u) => u.filename)).toEqual(["lines.wav", "clip.mp4"]);
  });

  it("refuses a request with no clip or no lines, and prices per second rounded up", () => {
    const p = provider(new FakeSync());
    expect(p.validateRequest(request({ providerOptions: {} })).ok).toBe(false);
    expect(p.validateRequest(request({ audioTimeline: undefined })).ok).toBe(false);
    expect(p.estimateCost(request({ durationMs: 5200 })).amount).toBe(0.3);
  });

  it("reads Sync Labs' states and the finished clip", async () => {
    expect([syncState("PENDING"), syncState("PROCESSING"), syncState("COMPLETED"), syncState("REJECTED")]).toEqual([
      "queued",
      "processing",
      "succeeded",
      "failed",
    ]);
    const fake = new FakeSync();
    fake.next = { id: "gen-1", status: "COMPLETED", outputUrl: "https://assets.sync.so/out.mp4", outputDurationSeconds: 6, error: null, errorCode: null };
    const p = provider(fake);
    expect((await p.poll(ref)).state).toBe("succeeded");
    const result = await p.fetchResult(ref, request(), ctx(true));
    expect(result.outputs[0]).toMatchObject({ kind: "video", source: { type: "url", url: "https://assets.sync.so/out.mp4" } });
    expect(result.provenance.actualDurationMs).toBe(6000);
    expect(result.cost.amount).toBe(0.3);
    fake.next = { ...fake.next, status: "FAILED", outputUrl: null, error: "no face found", errorCode: "no_face" };
    const failed = await p.poll(ref);
    expect(failed.state).toBe("failed");
    expect(failed.failure?.code).toBe("sync_no_face");
  });

  it("classifies refusals: a busy account waits, a bad key is not retried", async () => {
    const fake = new FakeSync();
    const p = provider(fake);
    fake.fail = new SyncTransportError(429, "concurrency_limit_reached", "busy", 30_000);
    const busy = await p.submit(request(), { version: 1, sections: [] }, ctx(true)).catch((e) => e);
    expect(busy).toBeInstanceOf(GenerationProviderError);
    expect([busy.category, busy.retryable]).toEqual(["rate_limit", true]);
    fake.fail = new SyncTransportError(401, "http_401", "bad key");
    const auth = await p.poll(ref).catch((e) => e);
    expect([auth.category, auth.retryable]).toEqual(["auth", false]);
  });

  it("fails closed without a key on the worker", async () => {
    const p = new SyncLabsProvider({ env: {}, transportFactory: () => new FakeSync() });
    const err = await p.poll(ref).catch((e) => e);
    expect(err.code).toBe("sync_no_key");
  });
});

describe("lip sync on the clip: the HTTP transport", () => {
  it("uploads through a presigned address and creates with the key and the idempotency key", async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, method: String(init.method), headers: (init.headers ?? {}) as Record<string, string> });
      if (url.endsWith("/v2/assets/upload"))
        return new Response(JSON.stringify({ uploadUrl: "https://upload.example/put", url: "https://assets.sync.so/u/a.wav" }), { status: 200 });
      if (url === "https://upload.example/put") return new Response(null, { status: 200 });
      if (url.endsWith("/v2/generate")) return new Response(JSON.stringify({ id: "g1", status: "PENDING" }), { status: 201 });
      return new Response(JSON.stringify({ message: "nope", errorCode: "not_found" }), { status: 404 });
    }) as unknown as typeof fetch;
    const t = new HttpSyncTransport({ apiKey: KEY, fetchImpl });
    expect(await t.upload({ bytes: new Uint8Array(3), mime: "audio/wav", filename: "a.wav" })).toBe("https://assets.sync.so/u/a.wav");
    const g = await t.create({ model: "lipsync-2" }, "idem-1");
    expect(g).toMatchObject({ id: "g1", status: "PENDING" });
    expect(calls[0]!.headers["x-api-key"]).toBe(KEY);
    // the presigned PUT carries no key
    expect(calls[1]!.headers["x-api-key"]).toBeUndefined();
    expect(calls[2]!.headers["Idempotency-Key"]).toBe("idem-1");
    const err = await t.get("missing").catch((e) => e);
    expect(err).toBeInstanceOf(SyncTransportError);
    expect([err.status, err.code]).toEqual([404, "not_found"]);
    expect(String(err.message)).not.toContain(KEY);
  });
});

describe("lip sync on the clip: the lines as filmed", () => {
  it("places every recorded take inside the clip, and nothing past its end", () => {
    const snapshot = {
      timing: {
        segments: [
          { kind: "lead_in", startMs: 0, endMs: 500 },
          { kind: "dialogue", audioAssetId: TAKE1, startMs: 500, endMs: 2300 },
          { kind: "dialogue", audioAssetId: TAKE2, startMs: 5500, endMs: 7000 },
          { kind: "dialogue", audioAssetId: "late", startMs: 6500, endMs: 7000 },
        ],
      },
    };
    expect(dialogueTimelineOf(snapshot, 6000)).toEqual({
      durationMs: 6000,
      placements: [
        { assetId: TAKE1, atMs: 500, durationMs: 1800 },
        { assetId: TAKE2, atMs: 5500, durationMs: 500 },
      ],
    });
    expect(dialogueTimelineOf({ timing: { segments: [] } }, 6000)).toBeNull();
  });
});

describe("lip sync on the clip: the clip-first-frame rule", () => {
  it("lets a lip sync that names its clip through, and nothing else that isn't image-to-video", async () => {
    const { animationRequestViolations } = await import("@/domain/generation/animation");
    const frame = "44444444-4444-4444-8444-444444444444";
    const pkg = { references: { productionFrame: { assetId: frame } } };
    const base = { purpose: "animate_production_frame", startFrameAssetId: frame, references: [] };
    expect(
      animationRequestViolations({ ...base, modality: "lip_sync", providerOptions: { prismLipSyncOfAttemptId: "a1" } }, pkg),
    ).toEqual([]);
    expect(animationRequestViolations({ ...base, modality: "lip_sync", providerOptions: {} }, pkg)).toHaveLength(1);
    // the start frame rule still holds for a lip sync
    expect(
      animationRequestViolations(
        { ...base, startFrameAssetId: null, modality: "lip_sync", providerOptions: { prismLipSyncOfAttemptId: "a1" } },
        pkg,
      ).length,
    ).toBeGreaterThan(0);
  });
});
