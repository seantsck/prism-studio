import { randomUUID } from "node:crypto";
import type { CreateAttemptInput } from "@/data/generation-repository";
import { spendBlockers } from "@/domain/generation/gate";
import { generationRequestSchema, type CostEstimate, type GenerationRequest } from "@/domain/generation/schemas";
import type { GenerationAttempt, ProjectData } from "@/domain/schemas";
import type { GenerationConfig } from "./config";
import type { ModelRegistry } from "./registry";
import {
  SYNC_CLIP_OPTION,
  SYNC_LIPSYNC_MODEL,
  SYNC_PROVIDER_ID,
  SYNC_SOURCE_OPTION,
} from "./providers/sync/config";

/**
 * LIP-SYNC DUBBING (docs/lip-sync-dub.md) on the EXISTING queue: a NEW clip attempt of the Shot, made from its current
 * clip by redrawing the mouths to its recorded lines. It carries the clip's frozen package and fingerprint (what was
 * filmed is unchanged), so it is out of date exactly when that clip is; its request is the clip's request with the
 * engine, the modality and the dialogue track changed. When it finishes it becomes the Shot's clip (the clip it was
 * made from stays as history).
 */

type Segment = { kind?: unknown; audioAssetId?: unknown; startMs?: unknown; endMs?: unknown };

/** The lines as the clip was filmed with them: every recorded take inside the clip, at its place. */
export function dialogueTimelineOf(
  snapshot: Record<string, unknown>,
  durationMs: number,
): NonNullable<GenerationRequest["audioTimeline"]> | null {
  const segments = ((snapshot.timing as { segments?: unknown } | undefined)?.segments ?? []) as Segment[];
  const placements = segments.flatMap((s) => {
    const start = Number(s.startMs);
    const end = Number(s.endMs);
    if (s.kind !== "dialogue" || typeof s.audioAssetId !== "string" || !Number.isFinite(start) || start >= durationMs)
      return [];
    return [
      {
        assetId: s.audioAssetId,
        atMs: Math.max(0, start),
        durationMs: Math.max(1, Math.min(Number.isFinite(end) ? end : durationMs, durationMs) - Math.max(0, start)),
      },
    ];
  });
  return placements.length ? { durationMs, placements } : null;
}

/** Whether lip sync can be done on this server right now, and if not, why (a sentence for the creator). */
export function lipSyncAvailability(registry: ModelRegistry): { ok: true } | { ok: false; reason: string } {
  const model = registry.model(SYNC_PROVIDER_ID, SYNC_LIPSYNC_MODEL);
  if (!model) return { ok: false, reason: "Lip sync is not available on this server." };
  const a = registry.availabilityOf(model);
  if (a.available) return { ok: true };
  return {
    ok: false,
    reason: !a.enabled
      ? "Lip sync is not switched on for this site yet (Sync Labs is not enabled)."
      : !a.configured
        ? "Lip sync is not set up on this server yet (the Sync Labs key is missing)."
        : !a.paidGenerationEnabled
          ? "Paid generation is switched off on this server."
          : "Lip sync is not available right now.",
  };
}

export interface PrepareLipSyncArgs {
  data: ProjectData;
  shotId: string;
  /** the Shot's current clip */
  source: GenerationAttempt;
  registry: ModelRegistry;
  config: GenerationConfig;
  userId: string | null;
  idempotencyKey: string;
  expectedProjectRevision: string | null;
  now?: Date;
}

export type PreparedLipSync =
  | { ok: true; input: CreateAttemptInput; estimate: CostEstimate }
  | { ok: false; reasons: string[] };

export function prepareLipSync(args: PrepareLipSyncArgs): PreparedLipSync {
  const { data, source, registry } = args;
  const model = registry.model(SYNC_PROVIDER_ID, SYNC_LIPSYNC_MODEL);
  const adapter = registry.adapter(SYNC_PROVIDER_ID);
  if (!model || !adapter) return { ok: false, reasons: ["Lip sync is not available on this server."] };
  const can = lipSyncAvailability(registry);
  if (!can.ok) return { ok: false, reasons: [can.reason] };
  const shot = data.shots.find((s) => s.id === args.shotId);
  if (!shot) return { ok: false, reasons: ["That shot no longer exists."] };
  if (source.shotId !== shot.id || source.status !== "succeeded" || !source.outputAssetId || !source.request)
    return { ok: false, reasons: [`${shot.shotCode} has no finished clip to fix.`] };
  const durationMs = Math.round(source.durationMs ?? Number(source.request.durationMs) ?? 0);
  if (!(durationMs > 0)) return { ok: false, reasons: [`${shot.shotCode}'s clip has no known length.`] };
  const audioTimeline = dialogueTimelineOf(source.packageSnapshot, durationMs);
  if (!audioTimeline)
    return { ok: false, reasons: [`${shot.shotCode}'s clip was filmed without recorded lines to match.`] };

  let request: GenerationRequest;
  try {
    request = generationRequestSchema.parse({
      ...source.request,
      modality: "lip_sync",
      provider: model.provider,
      modelId: model.modelId,
      durationMs,
      audioTimeline,
      providerOptions: { [SYNC_CLIP_OPTION]: source.outputAssetId, [SYNC_SOURCE_OPTION]: source.id },
      idempotencyKey: args.idempotencyKey,
    });
  } catch {
    return { ok: false, reasons: [`${shot.shotCode}'s clip was made too long ago to fix this way.`] };
  }
  const valid = adapter.validateRequest(request, model);
  if (!valid.ok) return { ok: false, reasons: valid.errors };
  const estimate = adapter.estimateCost(request, model);
  if (registry.billsMoney(model)) {
    const policy = registry.spendPolicy();
    const blocked = spendBlockers({ paidEnabled: policy.enabled, maxUsd: policy.maxUsd, estimate });
    if (blocked.length) return { ok: false, reasons: blocked.map((b) => b.message) };
  }
  const now = (args.now ?? new Date()).toISOString();
  return {
    ok: true,
    estimate,
    input: {
      attempt: {
        id: randomUUID(),
        projectId: data.project.id,
        shotId: shot.id,
        provider: model.provider,
        model: model.modelId,
        modality: "video",
        prompt: source.prompt,
        negativePrompt: source.negativePrompt,
        // what was filmed is unchanged: the clip's frozen package, so freshness follows the clip's
        packageSnapshot: source.packageSnapshot,
        packageFingerprint: source.packageFingerprint,
        modelSettings: { ...source.modelSettings, lipSyncOf: source.id, providerOptions: request.providerOptions },
        // the clip and the takes are inputs: the worker may read them (and only them) to send them
        inputAssetIds: [source.outputAssetId, ...new Set(audioTimeline.placements.map((p) => p.assetId))],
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
        requestModality: "lip_sync",
        promptPlan: source.promptPlan,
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
      expectedShotUpdatedAt: shot.updatedAt,
      expectedProjectRevision: args.expectedProjectRevision,
      limits: {
        maxActivePerProject: args.config.limits.maxActivePerProject,
        maxSubmitsPerMinutePerUser: args.config.limits.maxSubmitsPerMinutePerUser,
      },
      now,
    },
  };
}

/** The clip attempt a dub was made from (null for any other attempt). */
export const lipSyncSourceOf = (a: Pick<GenerationAttempt, "request">): string | null => {
  const v = (a.request?.providerOptions as Record<string, unknown> | undefined)?.[SYNC_SOURCE_OPTION];
  return typeof v === "string" && v ? v : null;
};
