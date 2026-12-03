import { describe, expect, it } from "vitest";
import { GenerationProviderError } from "@/domain/generation/errors";
import type { GenerationRequest, PromptPlan } from "@/domain/generation/schemas";
import { ElevenLabsProvider, mapElevenLabsError } from "../adapter";
import { ELEVENLABS_SECRET_ENV, elevenLabsUsdFor } from "../config";
import { FakeElevenLabsTransport } from "../fake-transport";
import { HttpElevenLabsTransport } from "../http-transport";
import { ElevenLabsTransportError } from "../transport";
import { ELEVENLABS_REFUSED } from "@/domain/voices";

const plan: PromptPlan = { version: 1, sections: [] };
const req = (over: Partial<GenerationRequest>): GenerationRequest => ({
  schemaVersion: 1,
  modality: "voice",
  purpose: "line_voice",
  provider: "elevenlabs",
  modelId: "eleven-v4",
  prompt: { positive: "集合も早くしよう。", negative: "" },
  durationMs: null,
  resolution: null,
  aspectRatio: null,
  fps: null,
  seed: null,
  references: [],
  startFrameAssetId: null,
  endFrameAssetId: null,
  audioAssetIds: [],
  providerOptions: { voiceId: "v1" },
  idempotencyKey: "key-12345678",
  ...over,
});
const ctx = (
  read: (
    id: string,
  ) => Promise<{ bytes: Uint8Array; mime: string | null; filename: string } | null> = async () => null,
) => ({
  now: () => new Date("2026-12-02T04:00:00Z"),
  assets: { read },
});
const sample = "あ".repeat(120);

function provider(
  fake = new FakeElevenLabsTransport(),
  env: Record<string, string> = { [ELEVENLABS_SECRET_ENV]: "k" },
) {
  return { fake, p: new ElevenLabsProvider({ env, transportFactory: () => fake }) };
}

describe("ElevenLabs voices", () => {
  it("speaks a line: one request in the kept voice, one audio output, billed at the characters ElevenLabs reports", async () => {
    const { fake, p } = provider();
    const r = req({ providerOptions: { voiceId: "v1", previousText: "前の台詞" } });
    const sub = await p.submit(r, plan, ctx());
    expect(sub.state).toBe("succeeded");
    expect(fake.calls).toEqual([
      { op: "speak", voiceId: "v1", text: "集合も早くしよう。", modelId: "eleven_v4" },
    ]);
    const res = await p.fetchResult(
      {
        providerJobId: sub.providerJobId,
        model: "eleven-v4",
        pollCount: 0,
        submittedAt: null,
        idempotencyKey: "k",
      },
      r,
    );
    expect(res.outputs).toHaveLength(1);
    expect(res.outputs[0]).toMatchObject({ role: "primary", kind: "audio", mime: "audio/wav" });
    expect(res.cost.units).toBe(9);
    expect(res.cost.amount).toBe(elevenLabsUsdFor(9, 0.08));
  });

  it("prices a line by its characters before anything is sent", () => {
    const { p } = provider();
    expect(p.estimateCost(req({}))).toMatchObject({ amount: elevenLabsUsdFor(9, 0.08), units: 9 });
    expect(p.estimateCost(req({ purpose: "voice_keep" })).amount).toBe(0);
    expect(
      p.estimateCost(req({ purpose: "voice_design", providerOptions: { sampleText: sample } })).units,
    ).toBe(360);
  });

  it("designs three sample voices, each carrying the id that keeps it", async () => {
    const { fake, p } = provider();
    const r = req({
      purpose: "voice_design",
      prompt: { positive: "A calm young woman.", negative: "" },
      providerOptions: { sampleText: sample },
    });
    const sub = await p.submit(r, plan, ctx());
    const res = await p.fetchResult(
      {
        providerJobId: sub.providerJobId,
        model: "eleven-v4",
        pollCount: 0,
        submittedAt: null,
        idempotencyKey: "k",
      },
      r,
    );
    expect(res.outputs.map((o) => o.role)).toEqual(["primary", "variant", "variant"]);
    expect(res.outputs.map((o) => o.facts?.generatedVoiceId)).toEqual([
      "fake-gen-1",
      "fake-gen-2",
      "fake-gen-3",
    ]);
    expect(fake.calls[0]).toMatchObject({
      op: "design",
      description: "A calm young woman.",
      modelId: "eleven_ttv_v3",
    });
  });

  it("keeps a sample: the new voice id comes back with the sample itself, read before anything is created", async () => {
    const { fake, p } = provider();
    const r = req({
      purpose: "voice_keep",
      prompt: { positive: "A calm young woman.", negative: "" },
      references: [{ assetId: "a1", role: "other", order: 0, label: "chosen sample" }],
      providerOptions: { generatedVoiceId: "fake-gen-7", voiceName: "Yumeko" },
    });
    // a missing sample: nothing is created
    await expect(p.submit(r, plan, ctx())).rejects.toMatchObject({ code: "elevenlabs_sample_unavailable" });
    expect(fake.calls).toEqual([]);
    const bytes = new Uint8Array([1, 2, 3]);
    const sub = await p.submit(
      r,
      plan,
      ctx(async () => ({ bytes, mime: "audio/mpeg", filename: "s.mp3" })),
    );
    const res = await p.fetchResult(
      {
        providerJobId: sub.providerJobId,
        model: "eleven-v4",
        pollCount: 0,
        submittedAt: null,
        idempotencyKey: "k",
      },
      r,
    );
    expect(res.outputs[0]!.facts).toEqual({ voiceId: "fake-voice-7", generatedVoiceId: "fake-gen-7" });
    expect(fake.calls).toEqual([{ op: "keep", name: "Yumeko", generatedVoiceId: "fake-gen-7" }]);
  });

  it("copies a voice from a recording: the recording is read first, sent once, and comes back with the new voice id", async () => {
    const { fake, p } = provider();
    const r = req({
      purpose: "voice_clone",
      prompt: { positive: "Sean's voice.", negative: "" },
      references: [{ assetId: "rec", role: "other", order: 0, label: "own recording" }],
      providerOptions: { voiceName: "Sean (own voice)" },
    });
    expect(p.estimateCost(r).amount).toBe(0);
    await expect(p.submit(r, plan, ctx())).rejects.toMatchObject({
      code: "elevenlabs_recording_unavailable",
    });
    expect(fake.calls).toEqual([]);
    const bytes = new Uint8Array([7, 7, 7, 7]);
    const sub = await p.submit(
      r,
      plan,
      ctx(async () => ({ bytes, mime: "audio/mp4", filename: "memo.m4a" })),
    );
    const res = await p.fetchResult(
      {
        providerJobId: sub.providerJobId,
        model: "eleven-v4",
        pollCount: 0,
        submittedAt: null,
        idempotencyKey: "k",
      },
      r,
    );
    expect(fake.calls).toEqual([{ op: "clone", name: "Sean (own voice)", bytes: 4 }]);
    expect(res.outputs[0]).toMatchObject({
      mime: "audio/mp4",
      filename: "voice-1.m4a",
      facts: { voiceId: "fake-clone-1" },
    });
  });

  it("refuses what it cannot do, with a reason", () => {
    const { p } = provider();
    expect(p.validateRequest(req({ providerOptions: {} })).errors).toContain(
      "This speaker has no voice yet.",
    );
    expect(
      p.validateRequest(req({ purpose: "voice_design", providerOptions: { sampleText: "短い" } })).ok,
    ).toBe(false);
    expect(p.validateRequest(req({ purpose: "production_frame" })).errors).toContain(
      "ElevenLabs is used only for voices, sound and music.",
    );
  });

  it("needs its key on the worker, and none in the keyless local mode", async () => {
    const none = new ElevenLabsProvider({ env: {} });
    expect(none.info().requiredConfig).toEqual([ELEVENLABS_SECRET_ENV]);
    await expect(none.submit(req({}), plan, ctx())).rejects.toMatchObject({
      code: "elevenlabs_not_configured",
    });
    const fake = new FakeElevenLabsTransport();
    const local = new ElevenLabsProvider({ env: {}, keyless: true, transportFactory: () => fake });
    expect(local.info().requiredConfig).toEqual([]);
    await expect(local.submit(req({}), plan, ctx())).resolves.toMatchObject({ state: "succeeded" });
  });

  it("maps ElevenLabs' answers to Prism's taxonomy; an ambiguous one is never a clean refusal", () => {
    const e = (s: number | null, ps: string | null = null, code = "http") =>
      mapElevenLabsError(new ElevenLabsTransportError(s, code, "m", s == null || s >= 500, ps, 2000));
    expect(e(401, "quota_exceeded").category).toBe("quota");
    expect(e(401).category).toBe("auth");
    // a 403 about the key is a key problem; any other 403 is ElevenLabs turning down what was asked (not the key)
    expect(e(403, "missing_permissions")).toMatchObject({ category: "auth", code: "elevenlabs_http_403" });
    const refused = mapElevenLabsError(
      new ElevenLabsTransportError(
        403,
        "http_403",
        "This voice description is not allowed.",
        false,
        "voice_not_allowed",
      ),
    );
    expect(refused).toMatchObject({ category: "content_rejected", code: ELEVENLABS_REFUSED });
    expect(refused.options.retryable).toBe(false);
    // ElevenLabs' own reason is kept for the worker's log
    expect(refused.message).toBe(
      "ElevenLabs turned this request down: voice_not_allowed: This voice description is not allowed.",
    );
    expect(e(403).code).toBe(ELEVENLABS_REFUSED);
    expect(e(429)).toMatchObject({ category: "rate_limit" });
    expect(e(429).options.retryAfterMs).toBe(2000);
    expect(e(400, "voice_limit_reached").code).toBe("elevenlabs_voice_limit");
    expect(e(422).category).toBe("invalid_request");
    expect(e(null, null, "timeout").category).toBe("timeout");
    expect(e(503).category).toBe("provider_unavailable");
    expect(mapElevenLabsError(new Error("x"))).toBeInstanceOf(GenerationProviderError);
  });

  it("HTTP transport: the key only in the header, the documented paths and bodies, and a redacted error", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      if (url.includes("/design"))
        return new Response(
          JSON.stringify({
            previews: [
              {
                audio_base_64: Buffer.from("abc").toString("base64"),
                generated_voice_id: "g1",
                media_type: "audio/mpeg",
                duration_secs: 2,
              },
            ],
            text: "t",
          }),
          { status: 200 },
        );
      if (url.endsWith("/v1/text-to-voice") || url.endsWith("/v1/voices/add"))
        return new Response(JSON.stringify({ voice_id: "v9" }), { status: 200 });
      if (url.includes("bad"))
        return new Response(JSON.stringify({ detail: { status: "quota_exceeded", message: "no credits" } }), {
          status: 401,
        });
      return new Response(new Uint8Array([9, 9]), {
        status: 200,
        headers: { "content-type": "audio/mpeg", "character-cost": "12" },
      });
    }) as unknown as typeof fetch;
    const t = new HttpElevenLabsTransport({ apiKey: "secret-key", fetchImpl });
    const spoken = await t.speak({
      voiceId: "v1",
      text: "hi",
      modelId: "eleven_v4",
      outputFormat: "mp3_44100_128",
      timeoutMs: 1000,
    });
    expect(spoken.characterCost).toBe(12);
    expect(seen[0]!.url).toBe("https://api.elevenlabs.io/v1/text-to-speech/v1?output_format=mp3_44100_128");
    expect((seen[0]!.init.headers as Record<string, string>)["xi-api-key"]).toBe("secret-key");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({ text: "hi", model_id: "eleven_v4" });
    const d = await t.design({
      description: "d",
      text: "t",
      modelId: "eleven_ttv_v3",
      outputFormat: "mp3_44100_128",
      timeoutMs: 1000,
    });
    expect(d.previews[0]).toMatchObject({ generatedVoiceId: "g1", durationSecs: 2 });
    expect(await t.keep({ name: "n", description: "d", generatedVoiceId: "g1", timeoutMs: 1000 })).toEqual({
      voiceId: "v9",
    });
    const err = await t
      .speak({ voiceId: "bad", text: "hi", modelId: "m", outputFormat: "f", timeoutMs: 1000 })
      .catch((x) => x);
    expect(err).toBeInstanceOf(ElevenLabsTransportError);
    expect(err).toMatchObject({ status: 401, providerStatus: "quota_exceeded" });
    expect(String(err.message)).not.toContain("secret-key");
    const cloned = await t.clone({
      name: "Sean",
      description: "d",
      recording: { bytes: new Uint8Array([1, 2]), mime: "audio/mpeg", filename: "a.mp3" },
      timeoutMs: 1000,
    });
    expect(cloned).toEqual({ voiceId: "v9", requiresVerification: false });
    const last = seen.at(-1)!;
    expect(last.url).toBe("https://api.elevenlabs.io/v1/voices/add");
    expect(last.init.body).toBeInstanceOf(FormData);
    expect((last.init.body as FormData).get("name")).toBe("Sean");
    expect((last.init.headers as Record<string, string>)["content-type"]).toBeUndefined();
  });
});

describe("ElevenLabs sound", () => {
  const sound = (over: Partial<GenerationRequest> = {}) =>
    req({
      purpose: "shot_sound",
      prompt: { positive: "Rain on a roof.", negative: "" },
      durationMs: 4_000,
      providerOptions: {},
      ...over,
    });

  it("makes one sound exactly as long as asked, priced per second at $0.12 a minute", async () => {
    const { fake, p } = provider();
    expect(p.estimateCost(sound())).toMatchObject({ amount: 0.008, currency: "USD", units: 4 });
    const sub = await p.submit(sound(), plan, ctx());
    expect(fake.calls).toEqual([{ op: "sound", text: "Rain on a roof.", durationSeconds: 4, loop: false }]);
    const res = await p.fetchResult(
      {
        providerJobId: sub.providerJobId,
        model: "eleven-v4",
        pollCount: 0,
        submittedAt: null,
        idempotencyKey: "k",
      },
      sound(),
    );
    expect(res.outputs).toHaveLength(1);
    expect(res.outputs[0]).toMatchObject({ role: "primary", kind: "audio", filename: "sound-1.wav" });
    expect(res.cost).toMatchObject({ amount: 0.008 });
  });

  it("refuses a sound with no words, or shorter than half a second or longer than 30", () => {
    const { p } = provider();
    expect(p.validateRequest(sound({ prompt: { positive: " ", negative: "" } })).errors).toEqual([
      "Describe what the shot sounds like.",
    ]);
    expect(p.validateRequest(sound({ durationMs: 400 })).ok).toBe(false);
    expect(p.validateRequest(sound({ durationMs: 31_000 })).ok).toBe(false);
    expect(p.validateRequest(sound({ durationMs: 30_000 })).ok).toBe(true);
  });

  it("HTTP: the documented path and body", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(new Uint8Array([1, 2]), { status: 200, headers: { "content-type": "audio/mpeg" } });
    }) as unknown as typeof fetch;
    const t = new HttpElevenLabsTransport({ apiKey: "secret-key", fetchImpl });
    const r = await t.sound({
      text: "Rain",
      durationSeconds: 4.2,
      promptInfluence: 0.5,
      outputFormat: "mp3_44100_128",
      timeoutMs: 1000,
    });
    expect(r.bytes).toEqual(new Uint8Array([1, 2]));
    expect(seen[0]!.url).toBe("https://api.elevenlabs.io/v1/sound-generation?output_format=mp3_44100_128");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({
      text: "Rain",
      duration_seconds: 4.2,
      prompt_influence: 0.5,
    });
  });

  it("a scene's background is the same engine and price, asked for as a loop", async () => {
    const { fake, p } = provider();
    const bg = sound({
      purpose: "scene_ambience",
      prompt: { positive: "A busy gym.", negative: "" },
      durationMs: 30_000,
    });
    expect(p.validateRequest(bg).ok).toBe(true);
    expect(p.estimateCost(bg)).toMatchObject({ amount: 0.06, units: 30 });
    expect(p.compileRequest(bg).endpoint).toBe("POST /v1/sound-generation");
    const sub = await p.submit(bg, plan, ctx());
    expect(fake.calls).toEqual([{ op: "sound", text: "A busy gym.", durationSeconds: 30, loop: true }]);
    const res = await p.fetchResult(
      {
        providerJobId: sub.providerJobId,
        model: "eleven-v4",
        pollCount: 0,
        submittedAt: null,
        idempotencyKey: "k",
      },
      bg,
    );
    expect(res.outputs[0]).toMatchObject({ kind: "audio", filename: "background-1.wav" });
    expect(
      p.validateRequest(sound({ purpose: "scene_ambience", prompt: { positive: "", negative: "" } })).errors,
    ).toEqual(["Describe the background of this scene."]);
    expect(p.validateRequest(sound({ purpose: "scene_ambience", durationMs: 31_000 })).ok).toBe(false);
  });

  it("HTTP: a loop is asked for only when wanted", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(new Uint8Array([1]), { status: 200, headers: { "content-type": "audio/mpeg" } });
    }) as unknown as typeof fetch;
    const t = new HttpElevenLabsTransport({ apiKey: "secret-key", fetchImpl });
    await t.sound({
      text: "Gym",
      durationSeconds: 30,
      loop: true,
      promptInfluence: 0.5,
      outputFormat: "mp3_44100_128",
      timeoutMs: 1000,
    });
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({
      text: "Gym",
      duration_seconds: 30,
      loop: true,
      prompt_influence: 0.5,
    });
  });

  it("a key without the Sound Effects permission is named as such", () => {
    const e = mapElevenLabsError(
      new ElevenLabsTransportError(401, "http_401", "missing_permissions", false, "missing_permissions"),
    );
    expect(e.message).toContain("Sound Effects");
  });
});

describe("ElevenLabs music", () => {
  const music = (over: Partial<GenerationRequest> = {}) =>
    req({
      purpose: "scene_music",
      prompt: { positive: "Quiet piano. No vocals.", negative: "" },
      durationMs: 60_000,
      providerOptions: {},
      ...over,
    });

  it("composes one instrumental piece as long as asked, priced at $0.15 a minute", async () => {
    const { fake, p } = provider();
    expect(p.estimateCost(music())).toMatchObject({ amount: 0.15, units: 60 });
    const sub = await p.submit(music(), plan, ctx());
    expect(fake.calls).toEqual([{ op: "music", prompt: "Quiet piano. No vocals.", lengthMs: 60_000 }]);
    const res = await p.fetchResult(
      {
        providerJobId: sub.providerJobId,
        model: "eleven-v4",
        pollCount: 0,
        submittedAt: null,
        idempotencyKey: "k",
      },
      music(),
    );
    expect(res.outputs[0]).toMatchObject({ role: "primary", kind: "audio", filename: "music-1.wav" });
  });

  it("refuses music with no words, shorter than 3 s or longer than 5 minutes", () => {
    const { p } = provider();
    expect(p.validateRequest(music({ prompt: { positive: "", negative: "" } })).ok).toBe(false);
    expect(p.validateRequest(music({ durationMs: 2_000 })).ok).toBe(false);
    expect(p.validateRequest(music({ durationMs: 300_001 })).ok).toBe(false);
    expect(p.validateRequest(music({ durationMs: 300_000 })).ok).toBe(true);
  });

  it("HTTP: the documented path and body, always instrumental", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(new Uint8Array([1]), { status: 200, headers: { "content-type": "audio/mpeg" } });
    }) as unknown as typeof fetch;
    const t = new HttpElevenLabsTransport({ apiKey: "k", fetchImpl });
    await t.music({ prompt: "Piano", lengthMs: 12_000, outputFormat: "mp3_44100_128", timeoutMs: 1000 });
    expect(seen[0]!.url).toBe("https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({
      prompt: "Piano",
      music_length_ms: 12_000,
      force_instrumental: true,
    });
  });
});
