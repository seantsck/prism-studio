import { randomUUID } from "node:crypto";
import type { CreateSubjectImageAttemptInput } from "@/data/generation-repository";
import { spendBlockers } from "@/domain/generation/gate";
import { generationRequestSchema, type CostEstimate, type PromptPlan } from "@/domain/generation/schemas";
import { fingerprint } from "@/domain/hash";
import type { ProjectData } from "@/domain/schemas";
import type { GenerationConfig } from "./config";
import { ELEVENLABS_MODEL_ID, ELEVENLABS_PROVIDER_ID } from "./providers/elevenlabs/config";
import type { ModelRegistry } from "./registry";

/**
 * SOUND on the EXISTING queue (docs/sound.md): an audio attempt whose subject is ONE Shot's sound (its ambience and
 * effects, never its picture, clip or approval). The engine is ElevenLabs' sound effects, through the same ElevenLabs
 * model as voices; a paid call is refused outright while the deployment's spend gate is closed (the worker re-checks it).
 */
export interface SoundWork {
  shotId: string;
  /** what the shot sounds like, as sent to the engine */
  text: string;
  /** exactly as long as the shot's clip */
  durationMs: number;
}

export interface PrepareSoundArgs {
  data: ProjectData;
  work: SoundWork;
  registry: ModelRegistry;
  userId: string | null;
  idempotencyKey: string;
  config: GenerationConfig;
  now?: Date;
}

export type PreparedSound =
  | { ok: true; input: CreateSubjectImageAttemptInput; estimate: CostEstimate }
  | { ok: false; reasons: string[] };

/** Whether sound can be made on this server right now, and if not, why (a sentence for the creator). */
export function soundAvailability(registry: ModelRegistry): { ok: true } | { ok: false; reason: string } {
  const model = registry.model(ELEVENLABS_PROVIDER_ID, ELEVENLABS_MODEL_ID);
  if (!model) return { ok: false, reason: "Sound is not available on this server." };
  const a = registry.availabilityOf(model);
  if (a.available) return { ok: true };
  return {
    ok: false,
    reason: !a.enabled
      ? "Sound is not switched on for this site yet (ElevenLabs is not enabled)."
      : !a.configured
        ? "Sound is not set up on this server yet (the ElevenLabs key is missing)."
        : !a.paidGenerationEnabled
          ? "Paid generation is switched off on this server."
          : "Sound is not available right now.",
  };
}

export function prepareSound(args: PrepareSoundArgs): PreparedSound {
  const { data, work, registry } = args;
  const model = registry.model(ELEVENLABS_PROVIDER_ID, ELEVENLABS_MODEL_ID);
  const adapter = registry.adapter(ELEVENLABS_PROVIDER_ID);
  if (!model || !adapter) return { ok: false, reasons: ["Sound is not available on this server."] };
  const can = soundAvailability(registry);
  if (!can.ok) return { ok: false, reasons: [can.reason] };
  const shot = data.shots.find((s) => s.id === work.shotId);
  if (!shot) return { ok: false, reasons: ["That shot no longer exists."] };

  const text = work.text.trim();
  const request = generationRequestSchema.parse({
    schemaVersion: 1,
    modality: "voice",
    purpose: "shot_sound",
    provider: model.provider,
    modelId: model.modelId,
    prompt: { positive: text, negative: "" },
    durationMs: Math.round(work.durationMs),
    resolution: null,
    aspectRatio: null,
    fps: null,
    seed: null,
    references: [],
    startFrameAssetId: null,
    endFrameAssetId: null,
    audioAssetIds: [],
    providerOptions: {},
    idempotencyKey: args.idempotencyKey,
  });
  const valid = adapter.validateRequest(request, model);
  if (!valid.ok) return { ok: false, reasons: valid.errors };
  const estimate = adapter.estimateCost(request, model);
  if (registry.billsMoney(model)) {
    const policy = registry.spendPolicy();
    const blocked = spendBlockers({ paidEnabled: policy.enabled, maxUsd: policy.maxUsd, estimate });
    if (blocked.length) return { ok: false, reasons: blocked.map((b) => b.message) };
  }
  const snapshot = {
    purpose: "shot_sound",
    shotId: shot.id,
    shotCode: shot.shotCode,
    text,
    durationMs: request.durationMs,
  };
  const plan: PromptPlan = {
    version: 1,
    sections: [{ key: "performance", title: "Sound", lines: [text] }],
  };
  const now = (args.now ?? new Date()).toISOString();
  return {
    ok: true,
    estimate,
    input: {
      attempt: {
        id: randomUUID(),
        projectId: data.project.id,
        shotId: null,
        characterId: null,
        locationId: null,
        soundShotId: shot.id,
        provider: model.provider,
        model: model.modelId,
        modality: "audio",
        prompt: text,
        negativePrompt: "",
        packageSnapshot: snapshot,
        packageFingerprint: fingerprint(snapshot),
        modelSettings: { purpose: "shot_sound", intent: "shot_sound", providerOptions: {} },
        inputAssetIds: [],
        outputAssetId: null,
        costUsd: null,
        durationMs: null,
        status: "queued",
        reviewStatus: "unreviewed",
        rejectionCategories: [],
        reviewedAt: null,
        rejectionReason: "",
        notes: "",
        approved: false,
        requestModality: "voice",
        promptPlan: plan,
        request: JSON.parse(JSON.stringify(request)) as Record<string, unknown>,
        compatibility: null,
        acknowledgedIgnored: [],
        adaptationPlan: null,
        createdBy: args.userId,
        createdAt: now,
      },
      job: {
        id: randomUUID(),
        idempotencyKey: args.idempotencyKey,
        maxAttempts: args.config.limits.maxJobAttempts,
        queuePriority: 0,
        currency: estimate.currency,
      },
      estimate,
      limits: {
        maxActivePerProject: args.config.limits.maxActivePerProject,
        maxSubmitsPerMinutePerUser: args.config.limits.maxSubmitsPerMinutePerUser,
      },
      now,
    },
  };
}
