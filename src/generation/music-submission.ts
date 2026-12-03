import { randomUUID } from "node:crypto";
import type { CreateSubjectImageAttemptInput } from "@/data/generation-repository";
import { spendBlockers } from "@/domain/generation/gate";
import { generationRequestSchema, type CostEstimate, type PromptPlan } from "@/domain/generation/schemas";
import { fingerprint } from "@/domain/hash";
import type { ProjectData } from "@/domain/schemas";
import type { GenerationConfig } from "./config";
import {
  ELEVENLABS_MODEL_ID,
  ELEVENLABS_MUSIC_TEXT_MAX,
  ELEVENLABS_PROVIDER_ID,
} from "./providers/elevenlabs/config";
import type { ModelRegistry } from "./registry";

/**
 * MUSIC on the EXISTING queue (docs/music.md): an audio attempt whose subject is music made for ONE scene. The engine is
 * ElevenLabs music (always instrumental), through the same ElevenLabs model as voices and sound; a paid call is refused
 * outright while the deployment's spend gate is closed (the worker re-checks it).
 */
export interface MusicWork {
  sceneId: string;
  /** the mood, as sent to the engine */
  text: string;
  /** as long as the scene, or as the run of scenes it is made for */
  durationMs: number;
  /** the episode's music style (docs/music.md), sent with every piece so pieces made apart sound like one score */
  style?: string;
  /** the scenes after this one that the piece is also made for: they play it on, without a break */
  coverSceneIds?: string[];
}

/** What is sent: the episode's style first (when there is one), then the piece's own words, within the limit. */
export function musicPromptOf(text: string, style: string | undefined): string {
  const st = (style ?? "").replace(/\s+/g, " ").trim();
  const head = st ? `Style of the whole score: ${/[.!?]$/.test(st) ? st : `${st}.`} ` : "";
  return `${head}${text.trim().slice(0, Math.max(0, ELEVENLABS_MUSIC_TEXT_MAX - head.length))}`.trim();
}

export interface PrepareMusicArgs {
  data: ProjectData;
  work: MusicWork;
  registry: ModelRegistry;
  userId: string | null;
  idempotencyKey: string;
  config: GenerationConfig;
  now?: Date;
}

export type PreparedMusic =
  | { ok: true; input: CreateSubjectImageAttemptInput; estimate: CostEstimate }
  | { ok: false; reasons: string[] };

/** Whether music can be made on this server right now, and if not, why (a sentence for the creator). */
export function musicAvailability(registry: ModelRegistry): { ok: true } | { ok: false; reason: string } {
  const model = registry.model(ELEVENLABS_PROVIDER_ID, ELEVENLABS_MODEL_ID);
  if (!model) return { ok: false, reason: "Music is not available on this server." };
  const a = registry.availabilityOf(model);
  if (a.available) return { ok: true };
  return {
    ok: false,
    reason: !a.enabled
      ? "Music is not switched on for this site yet (ElevenLabs is not enabled)."
      : !a.configured
        ? "Music is not set up on this server yet (the ElevenLabs key is missing)."
        : !a.paidGenerationEnabled
          ? "Paid generation is switched off on this server."
          : "Music is not available right now.",
  };
}

export function prepareMusic(args: PrepareMusicArgs): PreparedMusic {
  const { data, work, registry } = args;
  const model = registry.model(ELEVENLABS_PROVIDER_ID, ELEVENLABS_MODEL_ID);
  const adapter = registry.adapter(ELEVENLABS_PROVIDER_ID);
  if (!model || !adapter) return { ok: false, reasons: ["Music is not available on this server."] };
  const can = musicAvailability(registry);
  if (!can.ok) return { ok: false, reasons: [can.reason] };
  const scene = data.scenes.find((s) => s.id === work.sceneId);
  if (!scene) return { ok: false, reasons: ["That scene no longer exists."] };

  const text = work.text.trim();
  const sent = musicPromptOf(text, work.style);
  const request = generationRequestSchema.parse({
    schemaVersion: 1,
    modality: "voice",
    purpose: "scene_music",
    provider: model.provider,
    modelId: model.modelId,
    prompt: { positive: sent, negative: "" },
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
    purpose: "scene_music",
    sceneId: scene.id,
    sceneNumber: scene.sceneNumber,
    text,
    durationMs: request.durationMs,
    // only when set, so a piece made for one scene without a style keeps its fingerprint as before
    ...(work.style?.trim() ? { style: work.style.trim() } : {}),
    ...(work.coverSceneIds?.length ? { coverSceneIds: [...work.coverSceneIds] } : {}),
  };
  const plan: PromptPlan = {
    version: 1,
    sections: [{ key: "performance", title: "Music", lines: [sent] }],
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
        musicSceneId: scene.id,
        provider: model.provider,
        model: model.modelId,
        modality: "audio",
        prompt: sent,
        negativePrompt: "",
        packageSnapshot: snapshot,
        packageFingerprint: fingerprint(snapshot),
        modelSettings: { purpose: "scene_music", intent: "scene_music", providerOptions: {} },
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
