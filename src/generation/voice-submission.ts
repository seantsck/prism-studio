import { randomUUID } from "node:crypto";
import type { CreateSubjectImageAttemptInput } from "@/data/generation-repository";
import { spendBlockers } from "@/domain/generation/gate";
import {
  generationRequestSchema,
  type CostEstimate,
  type PromptPlan,
  type VoicePurpose,
} from "@/domain/generation/schemas";
import { fingerprint } from "@/domain/hash";
import type { ProjectData } from "@/domain/schemas";
import type { GenerationConfig } from "./config";
import { ELEVENLABS_MODEL_ID, ELEVENLABS_PROVIDER_ID } from "./providers/elevenlabs/config";
import type { ModelRegistry } from "./registry";

/**
 * Voices on the EXISTING queue (docs/voices.md): an audio attempt whose subject is a Character (its sample voices, or
 * the one kept) or a dialogue line (its speech). The voice engine is fixed (ElevenLabs); a paid call is refused outright
 * while the deployment's spend gate is closed (the worker re-checks it before the call). Every refusal is a sentence
 * the creator can act on.
 */
export const VOICE_MODEL = `${ELEVENLABS_PROVIDER_ID}/${ELEVENLABS_MODEL_ID}`;

export type VoiceWork =
  | {
      kind: "voice_design";
      characterId: string;
      /** an extra's scene (docs/voices.md): whose voice in that scene this is */
      sceneId?: string | null;
      description: string;
      sampleText: string;
    }
  | {
      kind: "voice_keep";
      characterId: string;
      sceneId?: string | null;
      description: string;
      voiceName: string;
      generatedVoiceId: string;
      /** the chosen sample (an output of the design attempt), sent back as the new voice's sample */
      sampleAssetId: string;
    }
  | {
      kind: "voice_clone";
      characterId: string;
      sceneId?: string | null;
      description: string;
      voiceName: string;
      /** the creator's own recording (an audio Asset of the project) */
      recordingAssetId: string;
    }
  | {
      kind: "line_voice";
      lineId: string;
      characterId: string | null;
      voiceId: string;
      text: string;
      previousText: string;
      nextText: string;
    };

export interface PrepareVoiceArgs {
  data: ProjectData;
  work: VoiceWork;
  registry: ModelRegistry;
  userId: string | null;
  idempotencyKey: string;
  config: GenerationConfig;
  now?: Date;
}

export type PreparedVoice =
  | { ok: true; input: CreateSubjectImageAttemptInput; estimate: CostEstimate }
  | { ok: false; reasons: string[] };

/** Whether voices can be made on this server right now, and if not, why (a sentence for the creator). */
export function voiceAvailability(registry: ModelRegistry): { ok: true } | { ok: false; reason: string } {
  const model = registry.model(ELEVENLABS_PROVIDER_ID, ELEVENLABS_MODEL_ID);
  if (!model) return { ok: false, reason: "Voices are not available on this server." };
  const a = registry.availabilityOf(model);
  if (a.available) return { ok: true };
  return {
    ok: false,
    reason: !a.enabled
      ? "Voices are not switched on for this site yet (ElevenLabs is not enabled)."
      : !a.configured
        ? "Voices are not set up on this server yet (the ElevenLabs key is missing)."
        : !a.paidGenerationEnabled
          ? "Paid generation is switched off on this server."
          : "Voices are not available right now.",
  };
}

export function prepareVoice(args: PrepareVoiceArgs): PreparedVoice {
  const { data, work, registry } = args;
  const model = registry.model(ELEVENLABS_PROVIDER_ID, ELEVENLABS_MODEL_ID);
  const adapter = registry.adapter(ELEVENLABS_PROVIDER_ID);
  if (!model || !adapter) return { ok: false, reasons: ["Voices are not available on this server."] };
  const can = voiceAvailability(registry);
  if (!can.ok) return { ok: false, reasons: [can.reason] };

  const character =
    work.kind === "line_voice" ? null : (data.characters.find((c) => c.id === work.characterId) ?? null);
  if (work.kind !== "line_voice" && !character)
    return { ok: false, reasons: ["That character no longer exists."] };
  const line =
    work.kind === "line_voice" ? (data.dialogueLines.find((l) => l.id === work.lineId) ?? null) : null;
  if (work.kind === "line_voice" && !line) return { ok: false, reasons: ["That line no longer exists."] };
  if (
    work.kind === "voice_keep" &&
    !data.assets.some((a) => a.id === work.sampleAssetId && a.type === "audio")
  )
    return { ok: false, reasons: ["That sample voice is no longer in this project."] };
  if (
    work.kind === "voice_clone" &&
    !data.assets.some((a) => a.id === work.recordingAssetId && a.type === "audio")
  )
    return { ok: false, reasons: ["That recording is no longer in this project."] };

  const purpose: VoicePurpose = work.kind;
  const positive = work.kind === "line_voice" ? work.text : work.description;
  const providerOptions: Record<string, string> =
    work.kind === "voice_design"
      ? { sampleText: work.sampleText }
      : work.kind === "voice_keep"
        ? { generatedVoiceId: work.generatedVoiceId, voiceName: work.voiceName }
        : work.kind === "voice_clone"
          ? { voiceName: work.voiceName }
          : {
              voiceId: work.voiceId,
              ...(work.previousText ? { previousText: work.previousText } : {}),
              ...(work.nextText ? { nextText: work.nextText } : {}),
            };
  const references =
    work.kind === "voice_keep"
      ? [{ assetId: work.sampleAssetId, role: "other" as const, order: 0, label: "chosen sample" }]
      : work.kind === "voice_clone"
        ? [{ assetId: work.recordingAssetId, role: "other" as const, order: 0, label: "own recording" }]
        : [];
  const request = generationRequestSchema.parse({
    schemaVersion: 1,
    modality: "voice",
    purpose,
    provider: model.provider,
    modelId: model.modelId,
    prompt: { positive, negative: "" },
    durationMs: null,
    resolution: null,
    aspectRatio: null,
    fps: null,
    seed: null,
    references,
    startFrameAssetId: null,
    endFrameAssetId: null,
    audioAssetIds: [],
    providerOptions,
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
    purpose,
    ...(character ? { characterId: character.id, characterName: character.name } : {}),
    ...(line
      ? { lineId: line.id, text: positive, characterId: work.kind === "line_voice" ? work.characterId : null }
      : {}),
    ...(work.kind === "line_voice" ? { voiceId: work.voiceId } : {}),
    ...(work.kind === "voice_keep"
      ? { generatedVoiceId: work.generatedVoiceId, sampleAssetId: work.sampleAssetId }
      : {}),
    ...(work.kind === "voice_clone" ? { recordingAssetId: work.recordingAssetId } : {}),
    ...(work.kind !== "line_voice" ? { description: work.description } : {}),
    ...(work.kind !== "line_voice" && work.sceneId ? { sceneId: work.sceneId } : {}),
  };
  // what the Prompt Inspector shows (the worker needs a plan; the engine is sent only the text and the voice)
  const plan: PromptPlan = {
    version: 1,
    sections: [
      {
        key: "performance",
        title: work.kind === "line_voice" ? "Line" : "Voice",
        lines: [positive],
      },
      ...(work.kind === "voice_design"
        ? [{ key: "subject" as const, title: "Sample text", lines: [work.sampleText] }]
        : []),
    ],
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
        characterId: work.kind === "line_voice" ? null : work.characterId,
        locationId: null,
        ...(work.kind === "line_voice" ? { dialogueLineId: work.lineId } : {}),
        provider: model.provider,
        model: model.modelId,
        modality: "audio",
        prompt: positive,
        negativePrompt: "",
        packageSnapshot: snapshot,
        packageFingerprint: fingerprint(snapshot),
        modelSettings: { purpose, intent: purpose, providerOptions },
        inputAssetIds: references.map((r) => r.assetId),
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
