import { randomUUID } from "node:crypto";
import type { CreateSubjectImageAttemptInput } from "@/data/generation-repository";
import { spendBlockers } from "@/domain/generation/gate";
import { generationRequestSchema, type CostEstimate, type PromptPlan } from "@/domain/generation/schemas";
import { fingerprint } from "@/domain/hash";
import type { ProjectData } from "@/domain/schemas";
import type { GenerationConfig } from "./config";
import { ELEVENLABS_MODEL_ID, ELEVENLABS_PROVIDER_ID } from "./providers/elevenlabs/config";
import type { ModelRegistry } from "./registry";
import { soundAvailability } from "./sound-submission";

/**
 * A SCENE's BACKGROUND on the EXISTING queue (docs/sound.md): an audio attempt whose subject is the background of ONE
 * scene, made by ElevenLabs' sound effects as a smoothly looping piece (the adapter asks for a loop), through the same
 * ElevenLabs model as voices, sound and music; a paid call is refused outright while the spend gate is closed.
 */
export interface BackgroundWork {
  sceneId: string;
  /** what the background sounds like, as sent to the engine */
  text: string;
  /** the scene's length, at most 30 s (a longer scene repeats it) */
  durationMs: number;
}

export interface PrepareBackgroundArgs {
  data: ProjectData;
  work: BackgroundWork;
  registry: ModelRegistry;
  userId: string | null;
  idempotencyKey: string;
  config: GenerationConfig;
  now?: Date;
}

export type PreparedBackground =
  | { ok: true; input: CreateSubjectImageAttemptInput; estimate: CostEstimate }
  | { ok: false; reasons: string[] };

/** Backgrounds are sound effects: available exactly when shot sound is. */
export const backgroundAvailability = soundAvailability;

export function prepareBackground(args: PrepareBackgroundArgs): PreparedBackground {
  const { data, work, registry } = args;
  const model = registry.model(ELEVENLABS_PROVIDER_ID, ELEVENLABS_MODEL_ID);
  const adapter = registry.adapter(ELEVENLABS_PROVIDER_ID);
  if (!model || !adapter) return { ok: false, reasons: ["Sound is not available on this server."] };
  const can = backgroundAvailability(registry);
  if (!can.ok) return { ok: false, reasons: [can.reason] };
  const scene = data.scenes.find((s) => s.id === work.sceneId);
  if (!scene) return { ok: false, reasons: ["That scene no longer exists."] };

  const text = work.text.trim();
  const request = generationRequestSchema.parse({
    schemaVersion: 1,
    modality: "voice",
    purpose: "scene_ambience",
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
    purpose: "scene_ambience",
    sceneId: scene.id,
    sceneNumber: scene.sceneNumber,
    text,
    durationMs: request.durationMs,
  };
  const plan: PromptPlan = {
    version: 1,
    sections: [{ key: "performance", title: "Background", lines: [text] }],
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
        ambienceSceneId: scene.id,
        provider: model.provider,
        model: model.modelId,
        modality: "audio",
        prompt: text,
        negativePrompt: "",
        packageSnapshot: snapshot,
        packageFingerprint: fingerprint(snapshot),
        modelSettings: { purpose: "scene_ambience", intent: "scene_ambience", providerOptions: {} },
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
