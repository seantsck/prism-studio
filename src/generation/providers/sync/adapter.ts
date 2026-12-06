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
} from "@/domain/generation/schemas";
import type {
  CompiledRequestSummary,
  GenerationProviderAdapter,
  ProviderContext,
  ProviderJobRef,
} from "../../provider";
import { ffmpegDialogueTrack, type DialogueTrackBuilder } from "../runway/dialogue-track";
import {
  SYNC_CLIP_OPTION,
  SYNC_LIPSYNC_MODEL,
  SYNC_MAX_SECONDS,
  SYNC_PRICING_VERSION,
  SYNC_PROVIDER_ID,
  SYNC_SECRET_ENV,
  syncUsdPerSecond,
} from "./config";
import { SyncTransportError, type SyncGeneration, type SyncTransport } from "./transport";

/**
 * LIP-SYNC DUBBING (docs/lip-sync-dub.md): Sync Labs redraws the mouths of a Shot's EXISTING clip to match the Shot's
 * recorded lines, laid out on one track at their places (the same track Seedance gets for lip sync, built the same
 * way). The clip itself is never changed: the result is a NEW clip of the Shot.
 *
 *  - Credentials: `PRISM_STUDIO_PROVIDER_SYNC_API_KEY`, WORKER ONLY. The web queues it as worker-backed.
 *  - Paid per second of clip; the spend gate applies at submit and again in the worker.
 *  - Async: create (with the attempt's idempotency key, so a retried submit never makes a second generation), poll.
 *  - The clip goes by a short-lived private link when storage can issue one (else it is uploaded); the dialogue track
 *    is uploaded (Sync Labs' presigned upload). Neither link is ever logged or stored.
 */
const CLIP_URL_TTL_SECONDS = 60 * 60;

export interface SyncProviderOptions {
  env?: Record<string, string | undefined>;
  transportFactory?: (apiKey: string) => SyncTransport | Promise<SyncTransport>;
  dialogueTrack?: DialogueTrackBuilder;
}

const clipOf = (r: GenerationRequest) => {
  const v = r.providerOptions[SYNC_CLIP_OPTION];
  return typeof v === "string" && v ? v : null;
};

/** Sync Labs' status words → Prism's job states. */
export function syncState(status: string): GenerationStatus["state"] {
  const s = status.toUpperCase();
  if (s === "COMPLETED") return "succeeded";
  if (s === "PROCESSING") return "processing";
  if (s === "PENDING") return "queued";
  return "failed";
}

function failureOf(g: SyncGeneration): NonNullable<GenerationStatus["failure"]> {
  const s = g.status.toUpperCase();
  const message =
    s === "REJECTED"
      ? "Sync Labs turned this clip down."
      : s === "NO_OP"
        ? "Sync Labs found nothing to change in this clip (no face it could follow speaking)."
        : "Sync Labs could not redraw the mouths in this clip.";
  return {
    category: s === "REJECTED" ? "content_rejected" : "permanent",
    code: `sync_${(g.errorCode ?? s.toLowerCase()) || "failed"}`.slice(0, 60),
    message: g.error ? `${message} ${g.error}`.slice(0, 300) : message,
  };
}

function providerError(err: unknown): GenerationProviderError {
  if (err instanceof GenerationProviderError) return err;
  if (err instanceof SyncTransportError) {
    const s = err.status;
    const category =
      s === 401 || s === 403
        ? "auth"
        : s === 402
          ? "quota"
          : s === 429
            ? "rate_limit"
            : s === null || s >= 500
              ? "transient"
              : "invalid_request";
    return new GenerationProviderError(category, `sync_${err.code}`.slice(0, 60), err.message, {
      ...(err.retryAfterMs ? { retryAfterMs: err.retryAfterMs } : {}),
    });
  }
  return new GenerationProviderError("transient", "sync_unknown", "Sync Labs could not be reached.");
}

export class SyncLabsProvider implements GenerationProviderAdapter {
  private readonly env: Record<string, string | undefined>;
  private readonly transportFactory: (apiKey: string) => SyncTransport | Promise<SyncTransport>;
  private readonly dialogueTrack: DialogueTrackBuilder;

  constructor(opts: SyncProviderOptions = {}) {
    this.env = opts.env ?? process.env;
    this.dialogueTrack = opts.dialogueTrack ?? ffmpegDialogueTrack;
    this.transportFactory =
      opts.transportFactory ??
      (async (apiKey) => {
        const { HttpSyncTransport } = await import("./http-transport");
        return new HttpSyncTransport({ apiKey });
      });
  }

  info(): GenerationProviderInfo {
    return {
      provider: SYNC_PROVIDER_ID,
      displayName: "Sync Labs",
      kind: "real",
      description:
        "Sync Labs lipsync: redraws the mouths of a finished clip to match its recorded lines. Paid per second of clip.",
      requiredConfig: [SYNC_SECRET_ENV],
      webhooks: false,
    };
  }

  listModels(): GenerationModel[] {
    return [
      {
        provider: SYNC_PROVIDER_ID,
        modelId: SYNC_LIPSYNC_MODEL,
        displayName: "Lip sync on the clip (Sync Labs lipsync-2)",
        description: "Redraws the mouths of a finished clip so they match the shot's recorded lines.",
        kind: "real",
        lifecycle: "active",
        capabilities: {
          modalities: ["lip_sync"],
          references: {
            textPrompt: false,
            negativePrompt: false,
            referenceImages: false,
            maxReferences: 0,
            orderedReferences: false,
            characterReferences: false,
            styleReferences: false,
            locationReferences: false,
            startFrame: false,
            endFrame: false,
            referenceVideo: true,
            referenceAudio: true,
            keyframesExcludeReferences: false,
          },
          video: null,
          image: null,
          audio: {
            nativeDialogueAudio: false,
            audioConditioning: true,
            lipSync: true,
            referenceAudio: true,
            soundGeneration: false,
          },
          operational: {
            mode: "async",
            polling: true,
            webhook: false,
            cancellation: false,
            idempotency: true,
            maxConcurrency: 1,
            recommendedPollIntervalMs: 5_000,
            jobTimeoutMs: 20 * 60_000,
            rateLimitNotes: "Sync Labs plan dependent (concurrency_limit_reached answers carry a retry time).",
          },
          commercial: {
            pricing: "per_second",
            currency: "USD",
            costUnit: "second of clip",
            unitCost: syncUsdPerSecond(this.env),
          },
        },
      } as GenerationModel,
    ];
  }

  compileRequest(request: GenerationRequest): CompiledRequestSummary {
    return {
      endpoint: "POST /v2/generate (lipsync-2)",
      fields: {
        model: SYNC_LIPSYNC_MODEL,
        sync_mode: "cut_off",
        durationMs: request.durationMs,
        lines: request.audioTimeline?.placements.length ?? 0,
      },
      attachments: [
        ...(clipOf(request) ? [{ role: "video", assetId: clipOf(request)! }] : []),
        ...(request.audioTimeline?.placements ?? []).map((p) => ({
          role: "audio",
          assetId: p.assetId,
          note: `at ${(p.atMs / 1000).toFixed(2)} s`,
        })),
      ],
      notes: ["The lines are sent as one track as long as the clip, each at its place."],
    };
  }

  validateRequest(request: GenerationRequest): { ok: boolean; errors: string[] } {
    const errors: string[] = [];
    if (request.modality !== "lip_sync") errors.push("Sync Labs only redraws mouths on a clip.");
    if (!clipOf(request)) errors.push("The shot has no clip to redraw.");
    if (!request.audioTimeline?.placements.length) errors.push("The shot has no recorded lines to match.");
    if (request.durationMs == null || request.durationMs < 1000) errors.push("The clip is too short.");
    else if (request.durationMs > SYNC_MAX_SECONDS * 1000)
      errors.push(`A clip longer than ${SYNC_MAX_SECONDS} s is not sent.`);
    return { ok: errors.length === 0, errors };
  }

  estimateCost(request: GenerationRequest): CostEstimate {
    const usd = syncUsdPerSecond(this.env);
    if (request.durationMs == null) return { amount: null, currency: "USD", basis: "duration unknown", units: null };
    const seconds = Math.ceil(request.durationMs / 1000);
    return {
      amount: Math.round(seconds * usd * 10_000) / 10_000,
      currency: "USD",
      basis: `$${usd}/s × ${seconds} s (${SYNC_PRICING_VERSION})`,
      units: seconds,
    };
  }

  private async transport(): Promise<SyncTransport> {
    const key = this.env[SYNC_SECRET_ENV]?.trim();
    if (!key)
      throw new GenerationProviderError("auth", "sync_no_key", "The Sync Labs key is not set on this worker.", {
        retryable: false,
      });
    return this.transportFactory(key);
  }

  async submit(request: GenerationRequest, _plan: PromptPlan, ctx: ProviderContext): Promise<GenerationSubmission> {
    const valid = this.validateRequest(request);
    if (!valid.ok)
      throw new GenerationProviderError("invalid_request", "sync_invalid_request", valid.errors[0]!, {
        retryable: false,
      });
    const t = await this.transport();
    const clipId = clipOf(request)!;
    const timeline = request.audioTimeline!;
    try {
      // the lines on one track as long as the clip, each take at its place
      const placements = [];
      for (const p of timeline.placements) {
        const audio = await ctx.assets.read(p.assetId);
        if (!audio)
          throw new GenerationProviderError("invalid_request", "sync_input_unavailable", "A recorded line could not be read.", {
            retryable: false,
          });
        placements.push({ audio, atMs: p.atMs, durationMs: p.durationMs });
      }
      const track = await this.dialogueTrack(placements, timeline.durationMs);
      const audioUrl = await t.upload({ bytes: track.bytes, mime: track.mime, filename: "lines.wav" });
      let videoUrl = (await ctx.assets.signedUrl?.(clipId, CLIP_URL_TTL_SECONDS)) ?? null;
      if (!videoUrl) {
        const clip = await ctx.assets.read(clipId);
        if (!clip || !(clip.mime ?? "").startsWith("video/"))
          throw new GenerationProviderError("invalid_request", "sync_input_unavailable", "The clip could not be read.", {
            retryable: false,
          });
        videoUrl = await t.upload({ bytes: clip.bytes, mime: clip.mime!, filename: "clip.mp4" });
      }
      const created = await t.create(
        {
          model: SYNC_LIPSYNC_MODEL,
          input: [
            { type: "video", url: videoUrl },
            { type: "audio", url: audioUrl },
          ],
          options: {
            // the clip keeps its length: the track is exactly as long as the clip
            sync_mode: "cut_off",
            temperature: 0.5,
            active_speaker_detection: { auto_detect: true },
          },
        },
        request.idempotencyKey.replace(/[^A-Za-z0-9._~-]/g, "-").slice(0, 128),
      );
      return {
        providerJobId: created.id,
        providerRequestId: null,
        state: syncState(created.status) === "failed" ? "queued" : (syncState(created.status) as "queued"),
        providerStatus: created.status,
        acceptedAt: ctx.now().toISOString(),
      };
    } catch (err) {
      throw providerError(err);
    }
  }

  async poll(ref: ProviderJobRef): Promise<GenerationStatus> {
    try {
      const g = await (await this.transport()).get(ref.providerJobId);
      const state = syncState(g.status);
      return {
        state,
        providerStatus: g.status,
        progress: null,
        retryAfterMs: null,
        failure: state === "failed" ? failureOf(g) : null,
      } as GenerationStatus;
    } catch (err) {
      throw providerError(err);
    }
  }

  async fetchResult(ref: ProviderJobRef, request: GenerationRequest, ctx: ProviderContext): Promise<GenerationResult> {
    let g: SyncGeneration;
    try {
      g = await (await this.transport()).get(ref.providerJobId);
    } catch (err) {
      throw providerError(err);
    }
    if (syncState(g.status) !== "succeeded" || !g.outputUrl)
      throw new GenerationProviderError("permanent", "sync_no_output", "Sync Labs finished without a clip.");
    const est = this.estimateCost(request);
    const durationMs = g.outputDurationSeconds ? Math.round(g.outputDurationSeconds * 1000) : null;
    return {
      outputs: [
        {
          role: "primary",
          position: 0,
          kind: "video",
          filename: "lip-sync.mp4",
          mime: "video/mp4",
          source: { type: "url", url: g.outputUrl },
          reported: { width: null, height: null, durationMs, fps: null },
        },
      ],
      provenance: {
        provider: SYNC_PROVIDER_ID,
        model: SYNC_LIPSYNC_MODEL,
        providerJobId: ref.providerJobId,
        providerRequestId: null,
        providerModelVersion: null,
        seed: null,
        startedAt: ref.submittedAt,
        completedAt: ctx.now().toISOString(),
        actualDurationMs: durationMs,
        actualResolution: null,
        actualFps: null,
        finishReason: g.status,
        usedInputs: ["clip", "dialogue_track"],
        settings: { model: SYNC_LIPSYNC_MODEL, sync_mode: "cut_off", temperature: 0.5 },
        metadata: { pricingVersion: SYNC_PRICING_VERSION },
      },
      cost: { amount: est.amount, currency: "USD", basis: est.basis, units: est.units },
    };
  }

  /**
   * Where finished clips may be downloaded from. Sync Labs' docs show its uploads on assets.sync.so; outputs are
   * expected there or on its storage. Every address still goes through the SSRF-safe downloader (https only,
   * public addresses only); a refused host is named in the error, so it is one line to add here.
   */
  allowedOutputHosts(): string[] {
    return ["*.sync.so", "*.synclabs.so", "*.amazonaws.com", "*.cloudfront.net", "storage.googleapis.com"];
  }
}
