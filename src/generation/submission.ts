import { createHash, randomUUID } from "node:crypto";
import type { CreateAttemptInput } from "@/data/generation-repository";
import { buildShotContext, type ShotContext } from "@/domain/context";
import { assembleGenerationPackage, type GenerationPackage } from "@/domain/generation-package";
import {
  evaluateCompatibility,
  type AdaptationChoice,
  type CompatibilityReport,
  type InputMode,
} from "@/domain/generation/compatibility";
import {
  buildGenerationRequest,
  evaluateGate,
  extendPreflightWithCompatibility,
  preflightForPurpose,
  type GateBlocker,
  type GenerationGate,
  type SpendGateInput,
} from "@/domain/generation/gate";
import { animationRequestViolations } from "@/domain/generation/animation";
import {
  referenceIntegrityAcknowledgements,
  shotReferenceIntegrity,
} from "@/domain/generation/reference-integrity";
import { priorTakes, retakeAcknowledgements, type TakeVerdict } from "@/domain/generation/retake";
import { parseFrozenProviderPrompt, type AdaptedProviderPrompt } from "@/domain/generation/provider-prompt";
import { buildPromptPlan, normalizeDirection, type CreatorDirection } from "@/domain/generation/prompt-plan";
import {
  applyImageEdit,
  imageEditBlockers,
  transparencyBlockers,
  type ImageEditSpec,
} from "@/domain/generation/image-edit";
import type {
  CostEstimate,
  GenerationModel,
  GenerationPurpose,
  ModelAvailability,
} from "@/domain/generation/schemas";
import { runPreflight, type PreflightReport } from "@/domain/preflight";
import type { GenerationAttempt, ProjectData } from "@/domain/schemas";
import type { GenerationConfig } from "./config";
import type { ModelRegistry } from "./registry";

/**
 * Everything needed to decide, explain and (if allowed) create a generation. Pure given its inputs:
 * used by the server action, the Generate panel, the CLI and the tests, so they can never disagree.
 */
export interface Evaluation {
  ctx: ShotContext;
  pkg: GenerationPackage;
  /** Preflight including `generation.compat.*` items for this model. */
  report: PreflightReport;
  model: GenerationModel | null;
  availability: ModelAvailability | null;
  compatibility: CompatibilityReport | null;
  estimate: CostEstimate | null;
  gate: GenerationGate;
  /**
   * Phase 5B: the provider-facing prompt a provider-prompt policy derived for this model (null = the provider's own
   * plan compilation applies). Shown before submission; frozen unchanged into the request when submitted.
   */
  providerPrompt: AdaptedProviderPrompt | null;
}

export interface SharedShotEvaluation {
  ctx: ShotContext;
  pkg: GenerationPackage;
  basePreflight: PreflightReport;
}

export function buildSharedEvaluation(data: ProjectData, shotId: string, now?: Date): SharedShotEvaluation {
  const ctx = buildShotContext(data, shotId);
  return { ctx, pkg: assembleGenerationPackage(ctx, now), basePreflight: runPreflight(ctx) };
}

export function evaluateShotForModel(args: {
  data: ProjectData;
  shotId: string;
  registry: ModelRegistry;
  provider: string;
  modelId: string;
  acknowledged?: readonly string[];
  /** The user's explicit adaptation choices; absent = nothing is adapted (incompatibilities stay blockers). */
  adaptation?: AdaptationChoice;
  /** Models whose first/last frames exclude reference images: which mode to use (default keyframes). */
  inputMode?: InputMode;
  /** Normalized, non-secret model knobs (resolution tier, native audio, image quality). Recorded on the attempt. */
  providerOptions?: Record<string, unknown>;
  /**
   * Why the generation is requested. `production_frame` asks for a STILL candidate and never touches the Shot's
   * own generation modality. Default `shot_output`.
   */
  purpose?: GenerationPurpose;
  now?: Date;
  /** Reuse an already built context/package when evaluating several models for one shot. */
  shared?: SharedShotEvaluation;
  /** Phase 5B-I2: edit this source still (Production Frame candidates only); the source is sent first. */
  edit?: ImageEditSpec;
  /** Phase 5B-I6: the creator's direction (Production Frame candidates only); never replaces a protected line. */
  direction?: CreatorDirection | null;
  /**
   * The current human verdicts on this project's attempts (candidate reviews). With them, a paid animation that would
   * re-send a request identical to a rejected take needs its own acknowledgement. Absent = only the attempts' own
   * approve/reject status is known.
   */
  verdicts?: readonly TakeVerdict[];
}): Evaluation {
  const shared = args.shared ?? buildSharedEvaluation(args.data, args.shotId, args.now);
  const { ctx, pkg } = shared;
  const purpose: GenerationPurpose = args.purpose ?? "shot_output";
  const basePreflight = preflightForPurpose(shared.basePreflight, purpose);
  const model = args.registry.model(args.provider, args.modelId);
  const availability = model ? args.registry.availabilityOf(model) : null;
  let compatibility = model
    ? evaluateCompatibility(pkg, model, {
        adaptation: args.adaptation,
        inputMode: args.inputMode,
        protectedNotes: ctx.shot.generation.protectedComposition,
        purpose,
        // a picture drawn fresh from the references (a redo) is not sent the Shot's current picture
        withoutCurrentPicture: args.providerOptions?.prismImageOperation === "reference",
      })
    : null;
  const adapter = model ? args.registry.adapter(model.provider) : null;
  let estimate: CostEstimate | null = null;
  let providerPrompt: AdaptedProviderPrompt | null = null;
  const adapterBlockers: GateBlocker[] = [];
  if (model && adapter && compatibility?.compatible && compatibility.modality) {
    try {
      const built = buildPromptPlan(pkg, compatibility.adaptation?.promptAdaptation, {
        purpose,
        direction: args.direction,
      });
      const base = buildGenerationRequest({
        pkg,
        model,
        compatibility,
        plan: built,
        idempotencyKey: "estimate-only-key",
        providerOptions: args.providerOptions,
      });
      const editBlocked = args.edit ? imageEditBlockers(model, base) : [];
      const { request: req, plan } =
        args.edit && editBlocked.length === 0
          ? applyImageEdit(base, built, args.edit, model)
          : { request: base, plan: built };
      providerPrompt = parseFrozenProviderPrompt(req.providerOptions?.prismProviderPrompt);
      [...editBlocked, ...transparencyBlockers(model, req)].forEach((message, i) =>
        adapterBlockers.push({ code: `image.option.${i}`, source: "model", message }),
      );
      // Provider-specific limits the generic engine cannot know (e.g. prompt length) surface as explicit
      // ignored features: acknowledged by the user, recorded in the attempt, never silently dropped.
      const extra = adapter.additionalIgnoredFeatures?.(req, plan, model) ?? [];
      if (extra.length > 0) {
        compatibility = { ...compatibility, ignoredFeatures: [...compatibility.ignoredFeatures, ...extra] };
      }
      animationRequestViolations(req, pkg).forEach((message, i) =>
        adapterBlockers.push({ code: `animate.invariant.${i}`, source: "submission", message }),
      );
      // Before spend on an animation: the video model receives only the Production Frame, so (1) a reference that
      // frame was generated without cannot be added by animating it, and (2) a request identical to a creatively
      // rejected take is another roll of the same instruction. Both are explicit acknowledgements, recorded on the
      // attempt; free (mock / local) models are not gated.
      if (purpose === "animate_production_frame" && args.registry.billsMoney(model)) {
        const preSpend = [
          ...referenceIntegrityAcknowledgements(shotReferenceIntegrity(ctx, pkg, args.data.attempts)),
          ...retakeAcknowledgements(
            priorTakes({
              attempts: args.data.attempts,
              verdicts: args.verdicts ?? [],
              shotId: ctx.shot.id,
              request: req,
            }),
          ),
        ];
        if (preSpend.length > 0)
          compatibility = {
            ...compatibility,
            ignoredFeatures: [...compatibility.ignoredFeatures, ...preSpend],
          };
      }
      const check = adapter.validateRequest(req, model);
      if (!check.ok) {
        check.errors.forEach((message, i) =>
          adapterBlockers.push({ code: `adapter.invalid.${i}`, source: "model", message }),
        );
      }
      estimate = adapter.estimateCost(req, model);
    } catch {
      estimate = null;
    }
  }
  const report = extendPreflightWithCompatibility(basePreflight, compatibility);
  const policy = args.registry.spendPolicy();
  const spend: SpendGateInput | null =
    model && args.registry.billsMoney(model)
      ? {
          paidEnabled: policy.enabled,
          maxUsd: policy.maxUsd,
          estimate: compatibility?.compatible ? estimate : undefined,
        }
      : null;
  const baseGate = evaluateGate({
    preflight: basePreflight,
    pkg,
    model,
    availability,
    compatibility,
    acknowledged: args.acknowledged ?? [],
    purpose,
    spend,
  });
  const gate: GenerationGate =
    adapterBlockers.length > 0
      ? { ...baseGate, allowed: false, blockers: [...baseGate.blockers, ...adapterBlockers] }
      : baseGate;
  return { ctx, pkg, report, model, availability, compatibility, estimate, gate, providerPrompt };
}

/** Deterministic per (shot, attempt number, package, model): a double click replays instead of duplicating. */
export function submissionKey(
  shotId: string,
  nextAttemptNumber: number,
  fingerprint: string,
  modelRef: string,
) {
  return createHash("sha256")
    .update(`${shotId}|${nextAttemptNumber}|${fingerprint}|${modelRef}`)
    .digest("hex");
}

export interface PreparedSubmission {
  evaluation: Evaluation;
  input: CreateAttemptInput | null;
}

/** Builds the immutable attempt + job input, or null when the gate refuses. */
export function prepareSubmission(args: {
  data: ProjectData;
  shotId: string;
  registry: ModelRegistry;
  provider: string;
  modelId: string;
  acknowledged: string[];
  adaptation?: AdaptationChoice;
  inputMode?: InputMode;
  providerOptions?: Record<string, unknown>;
  purpose?: GenerationPurpose;
  userId: string | null;
  idempotencyKey: string;
  config: GenerationConfig;
  now?: Date;
  seed?: number | null;
  /** `GenerationRepository.projectRevision()` captured before `data` was loaded (null = unchecked). */
  projectRevision?: string | null;
  /** Phase 5B-I2: edit this source still; the result is a NEW Asset, the source is never modified. */
  edit?: ImageEditSpec;
  /** Phase 5B-I6: the creator's direction (Production Frame candidates only); recorded on the attempt. */
  direction?: CreatorDirection | null;
  /** The current human verdicts on this project's attempts (see `evaluateShotForModel`). */
  verdicts?: readonly TakeVerdict[];
}): PreparedSubmission {
  const now = args.now ?? new Date();
  const evaluation = evaluateShotForModel({ ...args, now });
  const { pkg, model, compatibility, gate, ctx, estimate } = evaluation;
  if (!gate.allowed || !model || !compatibility || !compatibility.modality)
    return { evaluation, input: null };

  const adapter = args.registry.adapter(model.provider)!;
  const builtPlan = buildPromptPlan(pkg, compatibility.adaptation?.promptAdaptation, {
    purpose: args.purpose,
    direction: args.direction,
  });
  // 5B-I6 still direction, or 5B-V1 an animation alternative's motion direction (both recorded on the attempt)
  const direction =
    args.purpose === "production_frame" || args.purpose === "animate_production_frame"
      ? normalizeDirection(args.direction)
      : null;
  const baseRequest = buildGenerationRequest({
    pkg,
    model,
    compatibility,
    plan: builtPlan,
    idempotencyKey: args.idempotencyKey,
    seed: args.seed ?? null,
    providerOptions: args.providerOptions,
  });
  // the gate above already refused an impossible edit or transparency (evaluateShotForModel saw the same edit)
  const { request, plan } = args.edit
    ? applyImageEdit(baseRequest, builtPlan, args.edit, model)
    : { request: baseRequest, plan: builtPlan };
  // Phase 2H: an animation is created only when its request starts from exactly the frozen Production Frame
  const violations = animationRequestViolations(request, pkg);
  if (violations.length > 0) {
    return {
      evaluation: {
        ...evaluation,
        gate: {
          allowed: false,
          unacknowledged: [],
          blockers: violations.map((message, i) => ({
            code: `animate.invariant.${i}`,
            source: "submission" as const,
            message,
          })),
        },
      },
      input: null,
    };
  }
  const check = adapter.validateRequest(request, model);
  if (!check.ok) {
    return {
      evaluation: {
        ...evaluation,
        gate: {
          allowed: false,
          unacknowledged: [],
          blockers: check.errors.map((message, i) => ({
            code: `adapter.invalid.${i}`,
            source: "model" as const,
            message,
          })),
        },
      },
      input: null,
    };
  }
  const priced = estimate ?? adapter.estimateCost(request, model);
  const used = new Set<string>([
    ...request.references.map((r) => r.assetId),
    ...(request.startFrameAssetId ? [request.startFrameAssetId] : []),
    ...(request.endFrameAssetId ? [request.endFrameAssetId] : []),
    ...request.audioAssetIds,
  ]);
  const stamp = now.toISOString();
  const attempt: Omit<GenerationAttempt, "attemptNumber"> = {
    id: randomUUID(),
    projectId: ctx.project.id,
    shotId: ctx.shot.id,
    provider: model.provider,
    model: model.modelId,
    modality: ctx.shot.generation.modality,
    prompt: request.prompt.positive,
    negativePrompt: request.prompt.negative,
    packageSnapshot: JSON.parse(JSON.stringify(pkg)) as Record<string, unknown>,
    packageFingerprint: pkg.provenance.fingerprint,
    modelSettings: {
      ...(request.purpose ? { purpose: request.purpose } : {}),
      durationMs: request.durationMs,
      resolution: request.resolution,
      aspectRatio: request.aspectRatio,
      fps: request.fps,
      seed: request.seed,
      providerOptions: request.providerOptions,
      // lineage (Phase 5B-I2): the edited source; the new image is always a new Asset
      ...(args.edit ? { editSourceAssetId: args.edit.sourceAssetId } : {}),
      // Phase 5B-I6: the creator's direction for this still (Additional direction / Alternate Composition)
      ...(direction ? { creatorDirection: direction } : {}),
    },
    inputAssetIds: [...used].sort(),
    outputAssetId: null,
    costUsd: null,
    durationMs: request.durationMs,
    status: "queued",
    reviewStatus: "unreviewed",
    rejectionCategories: [],
    reviewedAt: null,
    rejectionReason: "",
    notes: "",
    approved: false,
    requestModality: request.modality,
    promptPlan: plan,
    request: JSON.parse(JSON.stringify(request)) as Record<string, unknown>,
    compatibility: JSON.parse(JSON.stringify(compatibility)) as Record<string, unknown>,
    acknowledgedIgnored: [...args.acknowledged].sort(),
    adaptationPlan: compatibility.adaptation
      ? (JSON.parse(JSON.stringify(compatibility.adaptation)) as Record<string, unknown>)
      : null,
    createdBy: args.userId,
    createdAt: stamp,
  };
  return {
    evaluation,
    input: {
      attempt,
      job: {
        id: randomUUID(),
        idempotencyKey: args.idempotencyKey,
        maxAttempts: args.config.limits.maxJobAttempts,
        queuePriority: 0,
        currency: priced.currency,
      },
      estimate: priced,
      expectedShotUpdatedAt: ctx.shot.updatedAt,
      expectedProjectRevision: args.projectRevision ?? null,
      // follows the purpose, not the caller: every animation is accepted only while its frame is still selected
      expectedAnimationProductionFrameId:
        request.purpose === "animate_production_frame"
          ? (pkg.references.productionFrame?.frameId ?? null)
          : null,
      limits: {
        maxActivePerProject: args.config.limits.maxActivePerProject,
        maxSubmitsPerMinutePerUser: args.config.limits.maxSubmitsPerMinutePerUser,
      },
      now: stamp,
    },
  };
}
