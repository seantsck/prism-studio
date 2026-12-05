import { describe, expect, it } from "vitest";
import { buildSeedProject } from "@/data/seed";
import type { GenerationRequest } from "@/domain/generation/schemas";
import { readGenerationConfig } from "../config";
import { createRegistry } from "../registry";
import { prepareSound } from "../sound-submission";
import { RunwayProvider, type RunwayTask } from "../providers/runway/adapter";
import { clipSoundModel, RUNWAY_CLIP_SOUND } from "../providers/runway/clip-sound";
import type { ProviderContext } from "../provider";

/** Sound from the clip (docs/clip-sound.md): Runway video-to-audio watches the Shot's clip and makes its sound. */
const CLIP = "00000000-0000-4000-8000-00000000c11b";
const ENV = {
  NODE_ENV: "test",
  PRISM_STUDIO_GENERATION_PROVIDERS: "runway,elevenlabs",
  RUNWAYML_API_SECRET: "key_test_0123456789abcdef0123456789",
  PRISM_STUDIO_PROVIDER_ELEVENLABS_API_KEY: "test-elevenlabs-key",
  PRISM_STUDIO_ALLOW_PAID_GENERATION: "true",
  PRISM_STUDIO_MAX_GENERATION_USD: "5",
};

const request = (over: Partial<GenerationRequest> = {}): GenerationRequest => ({
  schemaVersion: 1,
  modality: "voice",
  purpose: "shot_sound",
  provider: "runway",
  modelId: RUNWAY_CLIP_SOUND,
  prompt: { positive: "Sneakers squeak, the ball bounces", negative: "" },
  durationMs: 5200,
  resolution: null,
  aspectRatio: null,
  fps: null,
  seed: null,
  references: [],
  startFrameAssetId: null,
  endFrameAssetId: null,
  audioAssetIds: [],
  providerOptions: { prismClipAssetId: CLIP },
  idempotencyKey: "clip-sound-key-0001",
  ...over,
});

function fake() {
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  const task: RunwayTask = {
    id: "task_snd",
    status: "SUCCEEDED",
    output: ["https://dnznrvs05pmza.cloudfront.net/sound.wav"],
    cost: { credits: 11 },
  };
  const client = {
    textToVideo: { create: async () => ({ id: "x" }) },
    imageToVideo: { create: async () => ({ id: "x" }) },
    textToImage: { create: async () => ({ id: "x" }) },
    post: async (path: string, opts: { body: Record<string, unknown> }) => {
      posts.push({ path, body: opts.body });
      return { id: "task_snd" };
    },
    tasks: { retrieve: async () => task, delete: async () => undefined },
  };
  return { posts, provider: new RunwayProvider({ env: ENV, clientFactory: () => client as never }) };
}

const ctx = (signed: string | null): ProviderContext => ({
  now: () => new Date("2026-12-05T00:00:00Z"),
  assets: {
    read: async () => ({ bytes: new Uint8Array([0, 0, 0, 24]), mime: "video/mp4", filename: "clip.mp4" }),
    signedUrl: async (id: string) => (signed ? `${signed}?asset=${id}` : null),
  },
});

describe("Runway video-to-audio", () => {
  it("prices 2 credits a second, rounded up ($0.11 for a 5.2 s clip)", () => {
    const { provider } = fake();
    expect(provider.estimateCost(request(), clipSoundModel())).toMatchObject({
      amount: 0.11,
      units: 11,
      currency: "USD",
    });
  });

  it("sends the clip by a short-lived link, sound effects only, never speech; returns the sound", async () => {
    const { posts, provider } = fake();
    const sub = await provider.submit(
      request(),
      { version: 1, sections: [] },
      ctx("https://storage.example/s"),
    );
    expect(sub.providerJobId).toBe("task_snd");
    expect(posts).toEqual([
      {
        path: "/v1/video_to_audio",
        body: {
          model: "mirelo_sfx_2_0",
          videoUri: `https://storage.example/s?asset=${CLIP}`,
          duration: 5.2,
          format: "wav",
          numVariants: 1,
          preserveSpeech: false,
          negativePrompt: "speech, voices, dialogue, music",
          promptText: "Sneakers squeak, the ball bounces",
        },
      },
    ]);
    const result = await provider.fetchResult(
      { providerJobId: "task_snd", pollCount: 1 } as never,
      request(),
      ctx("https://storage.example/s"),
    );
    expect(result.outputs[0]).toMatchObject({ kind: "audio", role: "primary" });
    expect(result.cost).toMatchObject({ amount: 0.11, units: 11 });
  });

  it("refuses a request without a clip, or for anything but a shot's sound", () => {
    const { provider } = fake();
    const m = clipSoundModel();
    expect(provider.validateRequest(request({ providerOptions: {} }), m).ok).toBe(false);
    expect(provider.validateRequest(request({ purpose: "scene_music" }), m).ok).toBe(false);
    expect(provider.validateRequest(request({ modality: "image_to_video" }), m).ok).toBe(false);
    expect(provider.validateRequest(request(), m).ok).toBe(true);
  });
});

describe("a shot's sound from its clip, on the queue", () => {
  it("names Runway's model and the clip as the attempt's one input; from words stays ElevenLabs", () => {
    const data = buildSeedProject();
    const registry = createRegistry(ENV, readGenerationConfig(ENV));
    const shot = data.shots[0]!;
    const config = readGenerationConfig(ENV);
    const fromClip = prepareSound({
      data,
      work: { shotId: shot.id, text: "the ball", durationMs: 5000, fromClip: { assetId: CLIP } },
      registry,
      userId: null,
      idempotencyKey: "k-clip-0000001",
      config,
    });
    expect(fromClip.ok).toBe(true);
    if (!fromClip.ok) return;
    expect(fromClip.input.attempt).toMatchObject({
      provider: "runway",
      model: RUNWAY_CLIP_SOUND,
      soundShotId: shot.id,
      inputAssetIds: [CLIP],
    });
    expect(fromClip.estimate.amount).toBe(0.1);
    const fromWords = prepareSound({
      data,
      work: { shotId: shot.id, text: "the ball", durationMs: 5000 },
      registry,
      userId: null,
      idempotencyKey: "k-words-000001",
      config,
    });
    expect(fromWords.ok && fromWords.input.attempt.provider).toBe("elevenlabs");
  });
});
