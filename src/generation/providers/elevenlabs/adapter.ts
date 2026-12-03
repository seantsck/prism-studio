import { ELEVENLABS_REFUSED } from "@/domain/voices";
import { randomUUID } from "node:crypto";
import { GenerationProviderError } from "@/domain/generation/errors";
import type {
  CostEstimate,
  GenerationModel,
  GenerationProviderInfo,
  GenerationRequest,
  GenerationResult,
  GenerationStatus,
  GenerationSubmission,
  PromptPlan,
  ProviderOutput,
} from "@/domain/generation/schemas";
import type {
  CompiledRequestSummary,
  GenerationProviderAdapter,
  ProviderContext,
  ProviderJobRef,
} from "../../provider";
import {
  ELEVENLABS_DESCRIPTION_MAX,
  ELEVENLABS_DESIGN_MODEL,
  ELEVENLABS_DESIGN_PREVIEWS,
  ELEVENLABS_DESIGN_TEXT_MAX,
  ELEVENLABS_DESIGN_TEXT_MIN,
  ELEVENLABS_MAX_TEXT_CHARS,
  ELEVENLABS_MODEL_ID,
  ELEVENLABS_OUTPUT_FORMAT,
  ELEVENLABS_PRICING_VERSION,
  ELEVENLABS_MUSIC_MAX_MS,
  ELEVENLABS_MUSIC_MIN_MS,
  ELEVENLABS_MUSIC_PRICING_VERSION,
  ELEVENLABS_MUSIC_TEXT_MAX,
  elevenLabsMusicUsdPerMin,
  ELEVENLABS_SOUND_MAX_S,
  ELEVENLABS_SOUND_MIN_S,
  ELEVENLABS_SOUND_PRICING_VERSION,
  ELEVENLABS_SOUND_PROMPT_INFLUENCE,
  ELEVENLABS_SOUND_TEXT_MAX,
  elevenLabsSoundUsdFor,
  elevenLabsSoundUsdPerMin,
  ELEVENLABS_PROVIDER_ID,
  ELEVENLABS_SECRET_ENV,
  ELEVENLABS_TTS_MODEL,
  elevenLabsUsdFor,
  elevenLabsUsdPer1kChars,
} from "./config";
import { ElevenLabsTransportError, type ElevenLabsTransport } from "./transport";

/**
 * ElevenLabs voices (docs/voices.md). One Prism model; the request's PURPOSE picks the operation:
 *   voice_design  three sample voices from a description, read in the Character's own lines
 *   voice_keep    one of those samples saved as a voice in the ElevenLabs account (its sample is the output)
 *   line_voice    one dialogue line spoken in a kept voice
 *
 *  - Credentials: `PRISM_STUDIO_PROVIDER_ELEVENLABS_API_KEY`, WORKER ONLY. The web queues it as worker-backed.
 *  - Paid per character; the spend gate applies at submit and again in the worker.
 *  - Synchronous, like Photoroom: `submit` makes the billable call(s) and the worker ingests under the same lease. No
 *    idempotency key exists, so an ambiguous call is never re-sent (the worker's resubmission guard).
 */
const CALL_TIMEOUT_MS = 90_000;
/** composing music takes longer than speaking a line */
const MUSIC_TIMEOUT_MS = 240_000;
const chars = (s: string) => [...s].length;

interface HeldOutput {
  bytes: Uint8Array;
  mime: string;
  durationMs: number | null;
  facts: Record<string, string>;
}

interface Held {
  outputs: HeldOutput[];
  characterCost: number | null;
  requestId: string | null;
  startedAt: string;
  completedAt: string;
  at: number;
}

export interface ElevenLabsProviderOptions {
  env?: Record<string, string | undefined>;
  transportFactory?: (apiKey: string) => ElevenLabsTransport | Promise<ElevenLabsTransport>;
  /** Engineering only: no key is needed (a fake transport is used). Never in a customer-facing environment. */
  keyless?: boolean;
}

const str = (v: unknown, max = 2_000) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export class ElevenLabsProvider implements GenerationProviderAdapter {
  private readonly env: Record<string, string | undefined>;
  private readonly transportFactory: (apiKey: string) => ElevenLabsTransport | Promise<ElevenLabsTransport>;
  private readonly keyless: boolean;
  private readonly held = new Map<string, Held>();

  constructor(opts: ElevenLabsProviderOptions = {}) {
    this.env = opts.env ?? process.env;
    this.keyless = opts.keyless === true;
    this.transportFactory =
      opts.transportFactory ??
      (async (apiKey) => {
        const { HttpElevenLabsTransport } = await import("./http-transport");
        return new HttpElevenLabsTransport({ apiKey });
      });
  }

  info(): GenerationProviderInfo {
    return {
      provider: ELEVENLABS_PROVIDER_ID,
      displayName: "ElevenLabs",
      kind: "real",
      description:
        "ElevenLabs voices: a voice designed from a description for each speaker, then every line spoken in it. Paid per character.",
      requiredConfig: this.keyless ? [] : [ELEVENLABS_SECRET_ENV],
      webhooks: false,
    };
  }

  private usdPer1k(): number {
    return elevenLabsUsdPer1kChars(this.env);
  }

  private soundUsdPerMin(): number {
    return elevenLabsSoundUsdPerMin(this.env);
  }

  listModels(): GenerationModel[] {
    return [
      {
        provider: ELEVENLABS_PROVIDER_ID,
        modelId: ELEVENLABS_MODEL_ID,
        displayName: "ElevenLabs v4",
        description:
          "Expressive speech in 90+ languages, Japanese included, in voices designed for each speaker.",
        kind: "real",
        lifecycle: "active",
        capabilities: {
          modalities: ["voice"],
          references: {
            textPrompt: true,
            negativePrompt: false,
            referenceImages: false,
            maxReferences: 1,
            orderedReferences: false,
            characterReferences: false,
            styleReferences: false,
            locationReferences: false,
            startFrame: false,
            endFrame: false,
            referenceVideo: false,
            referenceAudio: true,
            keyframesExcludeReferences: false,
          },
          video: null,
          image: null,
          audio: {
            nativeDialogueAudio: true,
            audioConditioning: false,
            lipSync: false,
            referenceAudio: true,
            soundGeneration: false,
          },
          operational: {
            mode: "sync",
            polling: false,
            webhook: false,
            cancellation: false,
            idempotency: false,
            maxConcurrency: 2,
            recommendedPollIntervalMs: 1_000,
            jobTimeoutMs: 5 * 60_000,
            rateLimitNotes: "ElevenLabs limits requests running at once by plan (Starter: a few).",
          },
          commercial: {
            pricing: "per_output",
            currency: "USD",
            costUnit: "1,000 characters",
            unitCost: this.usdPer1k(),
          },
        },
      },
    ];
  }

  allowedOutputHosts(): string[] {
    return [];
  }

  compileRequest(request: GenerationRequest): CompiledRequestSummary {
    const o = request.providerOptions;
    const op = request.purpose;
    return {
      endpoint:
        op === "voice_design"
          ? "POST /v1/text-to-voice/design"
          : op === "voice_keep"
            ? "POST /v1/text-to-voice"
            : op === "voice_clone"
              ? "POST /v1/voices/add"
              : op === "shot_sound" || op === "scene_ambience"
                ? "POST /v1/sound-generation"
                : op === "scene_music"
                  ? "POST /v1/music"
                  : "POST /v1/text-to-speech/{voice_id}",
      fields: {
        operation: op ?? null,
        model:
          op === "voice_design" ? ELEVENLABS_DESIGN_MODEL : op === "line_voice" ? ELEVENLABS_TTS_MODEL : null,
        characters: op === "voice_design" ? chars(str(o.sampleText)) : chars(request.prompt.positive),
        estimatedUsd: this.estimateCost(request).amount,
      },
      attachments: request.references.map((r) => ({ role: r.role, assetId: r.assetId })),
      notes: ["The text is sent to ElevenLabs."],
    };
  }

  validateRequest(request: GenerationRequest) {
    const errors: string[] = [];
    const o = request.providerOptions;
    if (request.modelId !== ELEVENLABS_MODEL_ID) errors.push(`Unknown ElevenLabs model ${request.modelId}.`);
    if (request.purpose === "line_voice") {
      if (!str(o.voiceId)) errors.push("This speaker has no voice yet.");
      const n = chars(request.prompt.positive.trim());
      if (n === 0) errors.push("The line has no words to speak.");
      if (n > ELEVENLABS_MAX_TEXT_CHARS)
        errors.push(`A line can be at most ${ELEVENLABS_MAX_TEXT_CHARS} characters.`);
    } else if (request.purpose === "voice_design") {
      const d = chars(request.prompt.positive.trim());
      if (d === 0) errors.push("Describe how this person sounds.");
      if (d > ELEVENLABS_DESCRIPTION_MAX)
        errors.push(`A description can be at most ${ELEVENLABS_DESCRIPTION_MAX} characters.`);
      const t = chars(str(o.sampleText, 5_000));
      if (t < ELEVENLABS_DESIGN_TEXT_MIN || t > ELEVENLABS_DESIGN_TEXT_MAX)
        errors.push(
          `The sample text must be ${ELEVENLABS_DESIGN_TEXT_MIN} to ${ELEVENLABS_DESIGN_TEXT_MAX} characters.`,
        );
    } else if (request.purpose === "voice_keep") {
      if (!str(o.generatedVoiceId)) errors.push("Choose one of the sample voices.");
      if (!str(o.voiceName)) errors.push("The voice needs a name.");
      if (request.references.length !== 1) errors.push("Keeping a voice takes its one sample.");
    } else if (request.purpose === "voice_clone") {
      if (!str(o.voiceName)) errors.push("The voice needs a name.");
      if (request.references.length !== 1) errors.push("A voice is copied from one recording.");
    } else if (request.purpose === "shot_sound" || request.purpose === "scene_ambience") {
      const n = chars(request.prompt.positive.trim());
      if (n === 0)
        errors.push(
          request.purpose === "scene_ambience"
            ? "Describe the background of this scene."
            : "Describe what the shot sounds like.",
        );
      if (n > ELEVENLABS_SOUND_TEXT_MAX)
        errors.push(`A sound description can be at most ${ELEVENLABS_SOUND_TEXT_MAX} characters.`);
      const sec = (request.durationMs ?? 0) / 1000;
      if (!(sec >= ELEVENLABS_SOUND_MIN_S && sec <= ELEVENLABS_SOUND_MAX_S))
        errors.push(`A sound is ${ELEVENLABS_SOUND_MIN_S} to ${ELEVENLABS_SOUND_MAX_S} seconds long.`);
    } else if (request.purpose === "scene_music") {
      const n = chars(request.prompt.positive.trim());
      if (n === 0) errors.push("Describe the music for this scene.");
      if (n > ELEVENLABS_MUSIC_TEXT_MAX)
        errors.push(`A music description can be at most ${ELEVENLABS_MUSIC_TEXT_MAX} characters.`);
      const ms = request.durationMs ?? 0;
      if (!(ms >= ELEVENLABS_MUSIC_MIN_MS && ms <= ELEVENLABS_MUSIC_MAX_MS))
        errors.push(
          `Music is ${ELEVENLABS_MUSIC_MIN_MS / 1000} seconds to ${ELEVENLABS_MUSIC_MAX_MS / 60_000} minutes long.`,
        );
    } else errors.push("ElevenLabs is used only for voices, sound and music.");
    return { ok: errors.length === 0, errors };
  }

  estimateCost(request: GenerationRequest): CostEstimate {
    if (request.purpose === "scene_music") {
      const perMin = elevenLabsMusicUsdPerMin(this.env);
      const sec = Math.max(0, (request.durationMs ?? 0) / 1000);
      return {
        amount: Math.ceil((sec / 60) * perMin * 10_000) / 10_000,
        currency: "USD",
        basis: `ElevenLabs music: ${sec} s at $${perMin} per minute (${ELEVENLABS_MUSIC_PRICING_VERSION})`,
        units: sec,
      };
    }
    if (request.purpose === "shot_sound" || request.purpose === "scene_ambience") {
      const perMin = this.soundUsdPerMin();
      const sec = Math.max(0, (request.durationMs ?? 0) / 1000);
      return {
        amount: elevenLabsSoundUsdFor(sec, perMin),
        currency: "USD",
        basis: `ElevenLabs sound: ${sec} s at $${perMin} per minute (${ELEVENLABS_SOUND_PRICING_VERSION})`,
        units: sec,
      };
    }
    const rate = this.usdPer1k();
    if (request.purpose === "voice_keep" || request.purpose === "voice_clone")
      return {
        amount: 0,
        currency: "USD",
        basis:
          request.purpose === "voice_clone"
            ? "ElevenLabs: copying a voice from a recording is part of the plan, not charged per character"
            : "ElevenLabs: saving a designed voice is not charged per character",
        units: 0,
      };
    // a design reads its sample text once per sample voice (an upper estimate: ElevenLabs reports the real count)
    const n =
      request.purpose === "voice_design"
        ? chars(str(request.providerOptions.sampleText, 5_000)) * ELEVENLABS_DESIGN_PREVIEWS
        : chars(request.prompt.positive.trim());
    return {
      amount: elevenLabsUsdFor(n, rate),
      currency: "USD",
      basis: `ElevenLabs: ${n} characters at $${rate} per 1,000 (${ELEVENLABS_PRICING_VERSION})`,
      units: n,
    };
  }

  private async transport(): Promise<ElevenLabsTransport> {
    const key = this.keyless ? "keyless" : this.env[ELEVENLABS_SECRET_ENV]?.trim();
    if (!key) {
      throw new GenerationProviderError(
        "auth",
        "elevenlabs_not_configured",
        "Voices are not configured on this server.",
        { retryable: false },
      );
    }
    return this.transportFactory(key);
  }

  async submit(
    request: GenerationRequest,
    _plan: PromptPlan,
    ctx: ProviderContext,
  ): Promise<GenerationSubmission> {
    const v = this.validateRequest(request);
    if (!v.ok)
      throw new GenerationProviderError("invalid_request", "elevenlabs_invalid_request", v.errors[0]!, {
        retryable: false,
      });
    const transport = await this.transport();
    const o = request.providerOptions;
    const startedAt = ctx.now().toISOString();
    const call = { timeoutMs: CALL_TIMEOUT_MS, signal: ctx.signal };
    const held: Omit<Held, "completedAt" | "at"> = {
      outputs: [],
      characterCost: null,
      requestId: null,
      startedAt,
    };
    try {
      if (request.purpose === "scene_music") {
        const r = await transport.music({
          ...call,
          timeoutMs: MUSIC_TIMEOUT_MS,
          prompt: request.prompt.positive.trim(),
          lengthMs: request.durationMs ?? 0,
          outputFormat: ELEVENLABS_OUTPUT_FORMAT,
        });
        held.outputs.push({
          bytes: r.bytes,
          mime: audioMime(r.contentType),
          durationMs: request.durationMs,
          facts: {},
        });
        held.requestId = r.requestId;
      } else if (request.purpose === "shot_sound" || request.purpose === "scene_ambience") {
        const r = await transport.sound({
          ...call,
          text: request.prompt.positive.trim(),
          // a scene's background is made to repeat without a seam under a scene longer than one piece
          loop: request.purpose === "scene_ambience",
          durationSeconds: (request.durationMs ?? 0) / 1000,
          promptInfluence: ELEVENLABS_SOUND_PROMPT_INFLUENCE,
          outputFormat: ELEVENLABS_OUTPUT_FORMAT,
        });
        held.outputs.push({
          bytes: r.bytes,
          mime: audioMime(r.contentType),
          durationMs: request.durationMs,
          facts: {},
        });
        held.requestId = r.requestId;
      } else if (request.purpose === "line_voice") {
        const r = await transport.speak({
          ...call,
          voiceId: str(o.voiceId, 200),
          text: request.prompt.positive.trim(),
          modelId: ELEVENLABS_TTS_MODEL,
          outputFormat: ELEVENLABS_OUTPUT_FORMAT,
          previousText: str(o.previousText, 1_000) || undefined,
          nextText: str(o.nextText, 1_000) || undefined,
        });
        held.outputs.push({ bytes: r.bytes, mime: audioMime(r.contentType), durationMs: null, facts: {} });
        held.characterCost = r.characterCost;
        held.requestId = r.requestId;
      } else if (request.purpose === "voice_design") {
        const r = await transport.design({
          ...call,
          description: request.prompt.positive.trim(),
          text: str(o.sampleText, ELEVENLABS_DESIGN_TEXT_MAX),
          modelId: ELEVENLABS_DESIGN_MODEL,
          outputFormat: ELEVENLABS_OUTPUT_FORMAT,
        });
        if (r.previews.length === 0)
          throw new GenerationProviderError(
            "permanent",
            "elevenlabs_no_previews",
            "ElevenLabs returned no sample voices. Try a different description.",
            { retryable: false },
          );
        for (const p of r.previews.slice(0, ELEVENLABS_DESIGN_PREVIEWS))
          held.outputs.push({
            bytes: p.bytes,
            mime: audioMime(p.contentType),
            durationMs: p.durationSecs ? Math.round(p.durationSecs * 1000) : null,
            facts: { generatedVoiceId: p.generatedVoiceId },
          });
        held.characterCost = r.characterCost;
      } else if (request.purpose === "voice_clone") {
        // the recording is read BEFORE anything is created, so a missing recording costs nothing
        const recording = await ctx.assets.read(request.references[0]!.assetId);
        if (!recording)
          throw new GenerationProviderError(
            "invalid_request",
            "elevenlabs_recording_unavailable",
            "The recording could not be read from Prism storage.",
            { retryable: false },
          );
        const made = await transport.clone({
          ...call,
          name: str(o.voiceName, 100),
          description: request.prompt.positive.trim().slice(0, ELEVENLABS_DESCRIPTION_MAX),
          recording: {
            bytes: recording.bytes,
            mime: recording.mime ?? "audio/mpeg",
            filename: recording.filename || "recording.mp3",
          },
        });
        held.outputs.push({
          bytes: recording.bytes,
          mime: audioMime(recording.mime),
          durationMs: null,
          facts: {
            voiceId: made.voiceId,
            ...(made.requiresVerification ? { requiresVerification: "true" } : {}),
          },
        });
      } else {
        // voice_keep: the chosen sample is read BEFORE anything is created, so a missing sample costs nothing
        const sample = await ctx.assets.read(request.references[0]!.assetId);
        if (!sample)
          throw new GenerationProviderError(
            "invalid_request",
            "elevenlabs_sample_unavailable",
            "That sample voice could not be read from Prism storage.",
            { retryable: false },
          );
        const kept = await transport.keep({
          ...call,
          name: str(o.voiceName, 100),
          description: request.prompt.positive.trim().slice(0, ELEVENLABS_DESCRIPTION_MAX),
          generatedVoiceId: str(o.generatedVoiceId, 200),
        });
        held.outputs.push({
          bytes: sample.bytes,
          mime: audioMime(sample.mime),
          durationMs: null,
          facts: { voiceId: kept.voiceId, generatedVoiceId: str(o.generatedVoiceId, 200) },
        });
      }
    } catch (err) {
      throw mapElevenLabsError(err);
    }
    const providerJobId = `elevenlabs-${randomUUID()}`;
    const now = Date.now();
    for (const [k, h] of this.held) if (now - h.at > 60 * 60_000) this.held.delete(k);
    this.held.set(providerJobId, { ...held, completedAt: ctx.now().toISOString(), at: now });
    return {
      providerJobId,
      providerRequestId: held.requestId,
      state: "succeeded",
      providerStatus: "completed",
      acceptedAt: startedAt,
    };
  }

  async poll(ref: ProviderJobRef): Promise<GenerationStatus> {
    if (this.held.has(ref.providerJobId))
      return {
        state: "succeeded",
        providerStatus: "completed",
        progress: 1,
        retryAfterMs: null,
        failure: null,
      };
    return {
      state: "failed",
      providerStatus: "result_not_retained",
      progress: null,
      retryAfterMs: null,
      failure: notRetained(),
    };
  }

  async fetchResult(ref: ProviderJobRef, request: GenerationRequest): Promise<GenerationResult> {
    const held = this.held.get(ref.providerJobId);
    if (!held) {
      const f = notRetained();
      throw new GenerationProviderError(f.category, f.code, f.message, { retryable: false });
    }
    const rate = this.usdPer1k();
    const estimate = this.estimateCost(request);
    const ext = (mime: string) =>
      ({ "audio/wav": "wav", "audio/mp4": "m4a", "audio/ogg": "ogg", "audio/flac": "flac" })[mime] ?? "mp3";
    const stem =
      request.purpose === "voice_design"
        ? "voice-sample"
        : request.purpose === "voice_keep" || request.purpose === "voice_clone"
          ? "voice"
          : request.purpose === "shot_sound"
            ? "sound"
            : request.purpose === "scene_ambience"
              ? "background"
              : request.purpose === "scene_music"
                ? "music"
                : "line";
    const outputs: ProviderOutput[] = held.outputs.map((o, i) => ({
      role: i === 0 ? "primary" : "variant",
      position: i,
      kind: "audio",
      filename: `${stem}-${i + 1}.${ext(o.mime)}`,
      mime: o.mime,
      source: { type: "bytes", base64: Buffer.from(o.bytes).toString("base64") },
      ...(Object.keys(o.facts).length ? { facts: o.facts } : {}),
      reported: { width: null, height: null, durationMs: o.durationMs, fps: null },
    }));
    return {
      outputs,
      provenance: {
        provider: ELEVENLABS_PROVIDER_ID,
        model: ELEVENLABS_MODEL_ID,
        providerJobId: ref.providerJobId,
        providerRequestId: held.requestId,
        providerModelVersion:
          request.purpose === "voice_design"
            ? ELEVENLABS_DESIGN_MODEL
            : request.purpose === "line_voice"
              ? ELEVENLABS_TTS_MODEL
              : null,
        seed: null,
        startedAt: held.startedAt,
        completedAt: held.completedAt,
        actualDurationMs: null,
        actualResolution: null,
        actualFps: null,
        finishReason: "completed",
        usedInputs: request.references.map((r) => r.assetId),
        settings: { operation: request.purpose ?? null, outputFormat: ELEVENLABS_OUTPUT_FORMAT },
        metadata: {
          pricingVersion:
            request.purpose === "shot_sound" || request.purpose === "scene_ambience"
              ? ELEVENLABS_SOUND_PRICING_VERSION
              : request.purpose === "scene_music"
                ? ELEVENLABS_MUSIC_PRICING_VERSION
                : ELEVENLABS_PRICING_VERSION,
          characterCost: held.characterCost,
        },
      },
      // ElevenLabs reports the characters it billed (`character-cost`) on speech; otherwise the estimate stands
      cost:
        held.characterCost != null
          ? {
              amount: elevenLabsUsdFor(held.characterCost, rate),
              currency: "USD",
              basis: `ElevenLabs reported ${held.characterCost} characters at $${rate} per 1,000 (${ELEVENLABS_PRICING_VERSION})`,
              units: held.characterCost,
            }
          : {
              amount: estimate.amount,
              currency: "USD",
              basis: `${estimate.basis} (estimated)`,
              units: estimate.units,
            },
    };
  }
}

const audioMime = (contentType: string | null) => {
  const t = (contentType ?? "").toLowerCase();
  return t.includes("wav")
    ? "audio/wav"
    : t.includes("mp4") || t.includes("m4a") || t.includes("aac")
      ? "audio/mp4"
      : t.includes("ogg")
        ? "audio/ogg"
        : t.includes("flac")
          ? "audio/flac"
          : "audio/mpeg";
};

function notRetained() {
  return {
    category: "permanent" as const,
    code: "elevenlabs_result_not_retained",
    message:
      "ElevenLabs made the audio but the worker restarted before storing it. It may have been billed; make it again if needed.",
  };
}

/** Transport failure → Prism's taxonomy. An ambiguous outcome is never classified as a clean refusal. */
export function mapElevenLabsError(err: unknown): GenerationProviderError {
  if (err instanceof GenerationProviderError) return err;
  if (!(err instanceof ElevenLabsTransportError))
    return new GenerationProviderError("transient", "elevenlabs_unknown", "The ElevenLabs request failed.");
  const s = err.status;
  const ps = err.providerStatus ?? "";
  if (s === 401 || s === 403) {
    if (ps === "quota_exceeded")
      return new GenerationProviderError(
        "quota",
        "elevenlabs_quota_exceeded",
        "The ElevenLabs account has no characters left this month. Add credits or upgrade the plan in ElevenLabs.",
        { retryable: false },
      );
    // a 403 that is not about the key is ElevenLabs turning THIS request down (e.g. a voice description it will not
    // make: it makes no voice that sounds like a child). Its own reason is kept in the message, which only the worker's
    // log shows; the creator sees the category's words and the code.
    if (s === 403 && !/permission|api_key|unauthori[sz]ed|invalid_key/i.test(`${ps} ${err.message}`))
      return new GenerationProviderError(
        "content_rejected",
        ELEVENLABS_REFUSED,
        `ElevenLabs turned this request down: ${ps ? `${ps}: ` : ""}${err.message}`.slice(0, 300),
        { retryable: false },
      );
    return new GenerationProviderError(
      "auth",
      `elevenlabs_http_${s}`,
      `ElevenLabs refused the key, or the key lacks a permission (Text to Speech, Voices, Voice Generation, Sound Effects, Music). ${ps ? `${ps}: ` : ""}${err.message}`.slice(
        0,
        300,
      ),
      { retryable: false },
    );
  }
  if (s === 402)
    return new GenerationProviderError(
      "quota",
      "elevenlabs_payment_required",
      "The ElevenLabs plan does not cover this. Check the plan in ElevenLabs.",
      { retryable: false },
    );
  if (s === 429)
    return new GenerationProviderError(
      "rate_limit",
      "elevenlabs_rate_limited",
      "ElevenLabs is busy with this account's other requests.",
      { retryAfterMs: err.retryAfterMs ?? 5_000 },
    );
  if (s === 400 && ps === "voice_limit_reached")
    return new GenerationProviderError(
      "quota",
      "elevenlabs_voice_limit",
      "The ElevenLabs account has no room for another voice. Delete an unused voice in ElevenLabs, then try again.",
      { retryable: false },
    );
  if (s != null && s >= 400 && s < 500)
    return new GenerationProviderError(
      "invalid_request",
      `elevenlabs_http_${s}`,
      err.message || "ElevenLabs did not accept the request.",
      { retryable: false },
    );
  return new GenerationProviderError(
    err.code === "timeout" ? "timeout" : "provider_unavailable",
    `elevenlabs_${err.code}`,
    "ElevenLabs did not confirm the request; it may have been processed.",
  );
}
