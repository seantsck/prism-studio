import { z } from "zod";

/**
 * Provider-independent generation vocabulary. No React, no Supabase, no provider request shapes.
 * Provider-specific payloads live ONLY inside adapter modules (src/generation/providers/*).
 *
 *   GenerationPackage   what the filmmaker has decided (domain/generation-package.ts, frozen per attempt)
 *   PromptPlan          provider-independent, sectioned statement of intent (prompt-plan.ts)
 *   GenerationRequest   package + chosen model + normalized settings, what an adapter receives (this file)
 *   provider payload    private to the adapter
 */

const id = z.string().min(1);
const iso = z.string();

// ───────────────────────── Modalities ─────────────────────────

export const GENERATION_MODALITIES = [
  "text_to_image",
  "image_to_image",
  "text_to_video",
  "image_to_video",
  "video_to_video",
  "audio_to_video",
  "lip_sync",
  "voice",
  "upscale",
] as const;
export type GenerationModality = (typeof GENERATION_MODALITIES)[number];

export const IMAGE_MODALITIES: readonly GenerationModality[] = ["text_to_image", "image_to_image", "upscale"];
export const VIDEO_MODALITIES: readonly GenerationModality[] = [
  "text_to_video",
  "image_to_video",
  "video_to_video",
  "audio_to_video",
  "lip_sync",
];

/**
 * WHY a generation is requested (Phase 2G.2, extended in 2H). Independent of the Shot's final generation modality:
 *   shot_output               the Shot's final output (every generation before 2G.2)
 *   production_frame          an exploratory still that a human may promote to the Shot's Production Frame
 *   animate_production_frame  a Shot-output VIDEO whose exact first frame IS the Shot's selected, current Production
 *                             Frame (Phase 2H): image-to-video only, never a Storyboard, override or text-to-video
 * Frozen on the attempt's request; it never changes `shot.generation.modality`.
 */
export const GENERATION_PURPOSES = [
  "shot_output",
  "production_frame",
  "animate_production_frame",
  /** Phase 5B-I1: an image whose SUBJECT is a Character (portrait, identity / Look reference); never a Shot output. */
  "character_image",
  /** Phase 5B-I1: an image whose SUBJECT is a Location (concept, establishing view, angle, plate); never a Shot output. */
  "location_image",
  /**
   * Phase 5B-I3: a transparent cutout of an EXISTING image of a Character (segmentation / matting, never a generative
   * redraw). Executed by a local matting engine; the source pixels are kept, only an alpha channel is added.
   */
  "background_removal",
  /** A cover art image of the project itself (poster or key art); never a Shot output. */
  "cover_art",
  /**
   * Voices (docs/voices.md). `voice_design`: sample voices for a Character from a description; `voice_keep`: one of
   * those samples saved as the Character's voice; `line_voice`: a dialogue line spoken in the Character's voice. All
   * three are audio, never a Shot output.
   */
  "voice_design",
  "voice_keep",
  "line_voice",
  /** a voice copied from the creator's own recording (ElevenLabs Instant Voice Cloning), kept as the Character's voice */
  "voice_clone",
  /**
   * A Shot's sound (docs/sound.md): its ambience and effects, made from its written sound notes (migration 0074).
   * Audio whose subject is the Shot's SOUND, never the Shot itself: never a Shot output, never its approval.
   */
  "shot_sound",
  /** A scene's music (docs/music.md, migration 0075): an instrumental underscore made for the scene from a mood. */
  "scene_music",
  "scene_ambience",
] as const;
export type GenerationPurpose = (typeof GENERATION_PURPOSES)[number];

/** The purposes whose subject is a Shot (candidate sets, the Shot's history and approval are Shot-only). */
export type ShotGenerationPurpose = Extract<
  GenerationPurpose,
  "shot_output" | "production_frame" | "animate_production_frame"
>;
/** Narrows to a Shot purpose; a subject purpose (Character / Location image) is never a Shot purpose. */
export const shotPurposeOf = (p: GenerationPurpose): ShotGenerationPurpose =>
  p === "shot_output" || p === "production_frame" || p === "animate_production_frame" ? p : "shot_output";

/** The purposes that make speech (docs/voices.md): audio, whose subject is a Character or a dialogue line. */
export const VOICE_PURPOSES = ["voice_design", "voice_keep", "line_voice", "voice_clone"] as const;
export type VoicePurpose = (typeof VOICE_PURPOSES)[number];
export const isVoicePurpose = (p: GenerationPurpose): p is VoicePurpose =>
  (VOICE_PURPOSES as readonly string[]).includes(p);

/** The purpose of a frozen request; requests frozen before Phase 2G.2 carry none and are `shot_output`. */
export const purposeOfRequest = (r: { purpose?: GenerationPurpose | null }): GenerationPurpose =>
  r.purpose ?? "shot_output";

/**
 * A purpose read from untrusted JSON (a frozen request, a set's recommendation, a form field). Absent or unknown values
 * are `shot_output` (history before 2G.2), so an unexpected record never crashes and never gains a stricter meaning.
 */
export const parseGenerationPurpose = (raw: unknown): GenerationPurpose =>
  (GENERATION_PURPOSES as readonly unknown[]).includes(raw) ? (raw as GenerationPurpose) : "shot_output";

/** Whether attempts of this purpose are the Shot's OUTPUT (its video lifecycle, pipeline, final approval). */
export const isShotOutputPurpose = (p: GenerationPurpose): boolean => p !== "production_frame";

/**
 * A Production Frame candidate (an exploratory still), as opposed to an attempt at the Shot's own output. The Shot's
 * video lifecycle, pipeline status and "the shot changed since attempt N" notice are about OUTPUT attempts only.
 */
export const isProductionFrameAttempt = (a: { request?: Record<string, unknown> | null }): boolean =>
  parseGenerationPurpose(a.request?.purpose) === "production_frame";

/**
 * An attempt at the Shot's own OUTPUT (`shot_output` or `animate_production_frame`, including history with no purpose):
 * the only kind that may hold the Shot's single creative approval. A Production Frame candidate never may.
 */
export const isShotOutputAttempt = (a: { request?: Record<string, unknown> | null }): boolean =>
  isShotOutputPurpose(parseGenerationPurpose(a.request?.purpose));

/**
 * An attempt that animates the Shot's canonical Production Frame (Phase 2H). It IS a Shot-output attempt (pipeline,
 * review, Best, final approval all apply), never a Production Frame candidate.
 */
export const isAnimationAttempt = (a: { request?: Record<string, unknown> | null }): boolean =>
  parseGenerationPurpose(a.request?.purpose) === "animate_production_frame";

/** What a reference asset is FOR. Adapters receive explicit roles; they never guess from file names. */
export const REFERENCE_ROLES = [
  "identity",
  "character_look",
  "location",
  /**
   * Phase 2G.3: THE canonical Location View the Shot selected (one named viewpoint of its Location), never a generic
   * Location reference photo. Requests frozen before 2G.3 never contain it.
   */
  "location_view",
  "style",
  "storyboard",
  /**
   * The Shot's selected Production Frame, used as an image reference when generating Production Frame candidates.
   * Never sent by `animate_production_frame`: there the frame is the request's `startFrameAssetId` (one input slot).
   */
  "production_frame",
  "start_frame",
  "end_frame",
  "motion_reference",
  "other",
] as const;
export type ReferenceRole = (typeof REFERENCE_ROLES)[number];

// ───────────────────────── Capabilities ─────────────────────────

const resolutionSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type Resolution = z.infer<typeof resolutionSchema>;

export const modelCapabilitiesSchema = z.object({
  modalities: z.array(z.enum(GENERATION_MODALITIES)).min(1),
  references: z.object({
    textPrompt: z.boolean(),
    negativePrompt: z.boolean(),
    referenceImages: z.boolean(),
    maxReferences: z.number().int().min(0),
    orderedReferences: z.boolean(),
    characterReferences: z.boolean(),
    styleReferences: z.boolean(),
    locationReferences: z.boolean(),
    startFrame: z.boolean(),
    endFrame: z.boolean(),
    referenceVideo: z.boolean(),
    referenceAudio: z.boolean(),
    /**
     * The provider rejects first/last frames mixed with unpositioned reference images. When true, the input
     * mode (keyframes vs references) is an explicit choice (Phase 2E). Absent = false (older records).
     */
    keyframesExcludeReferences: z.boolean().optional(),
  }),
  video: z
    .object({
      minDurationMs: z.number().int().positive(),
      maxDurationMs: z.number().int().positive(),
      /** Granularity inside [min,max]; null = any value. Ignored when allowedDurationsMs is set. */
      durationStepMs: z.number().int().positive().nullable(),
      /** Exact allowed durations (some models only offer e.g. 5s and 10s). */
      allowedDurationsMs: z.array(z.number().int().positive()).nullable(),
      cameraControl: z.boolean(),
      motionPrompting: z.boolean(),
      maxResolution: resolutionSchema.nullable(),
      aspectRatios: z.array(z.string()),
      /**
       * Verified provider pixel canvas per aspect label ("21:9" → 1584×672), when the provider documents exact
       * dimensions. Labels describe the MODE; these dimensions define the actual request/transport canvas, so the
       * framing planner never re-derives pixels from nominal label arithmetic. Absent = not documented (older records).
       */
      providerCanvases: z.record(z.string(), resolutionSchema).optional(),
      fps: z.array(z.number().positive()),
    })
    .nullable(),
  image: z
    .object({
      resolutions: z.array(resolutionSchema),
      aspectRatios: z.array(z.string()),
      transparency: z.boolean(),
      editing: z.boolean(),
    })
    .nullable(),
  /**
   * Audio is NOT one capability. These are deliberately separate so the UI can say exactly what will
   * (not) happen to the performed dialogue.
   */
  audio: z.object({
    /** Model composes its own dialogue/sound from text. Does NOT use the performed take. */
    nativeDialogueAudio: z.boolean(),
    /** Model conditions the generated picture/motion on a supplied audio performance. */
    audioConditioning: z.boolean(),
    lipSync: z.boolean(),
    referenceAudio: z.boolean(),
    soundGeneration: z.boolean(),
  }),
  operational: z.object({
    mode: z.enum(["sync", "async"]),
    polling: z.boolean(),
    webhook: z.boolean(),
    cancellation: z.boolean(),
    idempotency: z.boolean(),
    maxConcurrency: z.number().int().positive(),
    recommendedPollIntervalMs: z.number().int().positive(),
    /** Prism gives up on a job after this long without a terminal provider state. */
    jobTimeoutMs: z.number().int().positive(),
    rateLimitNotes: z.string(),
  }),
  commercial: z.object({
    pricing: z.enum(["per_second", "per_output", "per_megapixel", "flat", "unknown"]),
    currency: z.string().length(3),
    costUnit: z.string(),
    /** null = unknown; Prism then shows "Unknown" instead of inventing a number. */
    unitCost: z.number().min(0).nullable(),
  }),
});
export type ModelCapabilities = z.infer<typeof modelCapabilitiesSchema>;

export const generationModelSchema = z.object({
  provider: id,
  modelId: id,
  displayName: z.string(),
  description: z.string(),
  /** "mock" models never leave the machine and never cost money. */
  kind: z.enum(["mock", "real"]),
  lifecycle: z.enum(["active", "deprecated", "retired"]),
  capabilities: modelCapabilitiesSchema,
});
export type GenerationModel = z.infer<typeof generationModelSchema>;

export const generationProviderInfoSchema = z.object({
  provider: id,
  displayName: z.string(),
  kind: z.enum(["mock", "real"]),
  description: z.string(),
  /** Environment variable NAMES the adapter needs (never values). */
  requiredConfig: z.array(z.string()),
  webhooks: z.boolean(),
  /**
   * Phase 5B-I3: the adapter runs entirely inside Prism's own worker (no external call, no upload) and costs nothing.
   * Absent = billable like any real provider (fail-safe): only an explicit `true` exempts it from the spend gate.
   */
  localNoCost: z.boolean().optional(),
});
export type GenerationProviderInfo = z.infer<typeof generationProviderInfoSchema>;

/** What the UI may know about a model. Never contains credentials. */
export const modelAvailabilitySchema = z.object({
  provider: id,
  providerName: z.string(),
  modelId: id,
  displayName: z.string(),
  description: z.string(),
  kind: z.enum(["mock", "real"]),
  modalities: z.array(z.enum(GENERATION_MODALITIES)),
  enabled: z.boolean(),
  configured: z.boolean(),
  /** Names of missing configuration entries (never their values). */
  missingConfig: z.array(z.string()),
  /** false only for billing models while the live-spend gate (PRISM_STUDIO_ALLOW_PAID_GENERATION) is closed. */
  paidGenerationEnabled: z.boolean(),
  available: z.boolean(),
  lifecycle: z.enum(["active", "deprecated", "retired"]),
});
export type ModelAvailability = z.infer<typeof modelAvailabilitySchema>;

// ───────────────────────── Prompt plan ─────────────────────────

export const PROMPT_SECTIONS = [
  "subject",
  "identity",
  "wardrobe",
  "environment",
  "composition",
  "camera",
  "action",
  "timing",
  "performance",
  "lighting",
  "continuity",
  "hard_constraints",
  "negative_constraints",
  /** Provider-canvas guidance from the adaptation plan; never changes the production camera intent above. */
  "provider_adaptation",
] as const;
export type PromptSectionKey = (typeof PROMPT_SECTIONS)[number];

export const promptPlanSchema = z.object({
  version: z.literal(1),
  sections: z.array(
    z.object({
      key: z.enum(PROMPT_SECTIONS),
      title: z.string(),
      lines: z.array(z.string()),
    }),
  ),
});
export type PromptPlan = z.infer<typeof promptPlanSchema>;

// ───────────────────────── Request ─────────────────────────

export const generationReferenceSchema = z.object({
  assetId: id,
  role: z.enum(REFERENCE_ROLES),
  /** 0-based position among references; only meaningful when the model has orderedReferences. */
  order: z.number().int().min(0),
  label: z.string(),
});
export type GenerationReference = z.infer<typeof generationReferenceSchema>;

export const generationRequestSchema = z.object({
  schemaVersion: z.literal(1),
  modality: z.enum(GENERATION_MODALITIES),
  /** Absent on requests frozen before Phase 2G.2: those are `shot_output`. */
  purpose: z.enum(GENERATION_PURPOSES).optional(),
  provider: id,
  modelId: id,
  prompt: z.object({ positive: z.string(), negative: z.string() }),
  durationMs: z.number().int().positive().nullable(),
  resolution: resolutionSchema.nullable(),
  aspectRatio: z.string().nullable(),
  fps: z.number().positive().nullable(),
  seed: z.number().int().nullable(),
  /** References the model WILL receive (after the compatibility engine removed unsupported ones). */
  references: z.array(generationReferenceSchema),
  startFrameAssetId: z.string().nullable(),
  endFrameAssetId: z.string().nullable(),
  /** Performed audio the model WILL be conditioned on, in script order. */
  audioAssetIds: z.array(id),
  /**
   * Lip sync (docs/lip-sync.md): where each of those takes plays in the clip. An adapter that takes reference audio
   * sends them as ONE track as long as the clip, each take at its place, so mouths move when the words play. Absent
   * on requests made before this (and when no audio is sent).
   */
  audioTimeline: z
    .object({
      durationMs: z.number().int().positive(),
      placements: z.array(
        z.object({ assetId: id, atMs: z.number().min(0), durationMs: z.number().positive() }),
      ),
    })
    .optional(),
  /** Adapter-specific knobs chosen in the UI/config. Free-form but never secret. */
  providerOptions: z.record(z.string(), z.unknown()),
  idempotencyKey: z.string().min(8),
});
export type GenerationRequest = z.infer<typeof generationRequestSchema>;

// ───────────────────────── Provider results ─────────────────────────

export const PROVIDER_JOB_STATES = ["queued", "processing", "succeeded", "failed", "cancelled"] as const;

export const generationSubmissionSchema = z.object({
  providerJobId: id,
  providerRequestId: z.string().nullable(),
  /** Provider status right after submission. */
  state: z.enum(["queued", "processing", "succeeded"]),
  providerStatus: z.string(),
  acceptedAt: iso,
});
export type GenerationSubmission = z.infer<typeof generationSubmissionSchema>;

export const OUTPUT_ROLES = ["primary", "variant", "preview", "thumbnail", "audio", "metadata"] as const;
export type OutputRole = (typeof OUTPUT_ROLES)[number];

/**
 * How a provider hands over one output. Either bytes the adapter already holds, or a URL the adapter
 * itself obtained from the provider (never from user input). Prism downloads/validates/ingests it and
 * never keeps depending on the URL.
 */
export const providerOutputSchema = z.object({
  role: z.enum(OUTPUT_ROLES),
  position: z.number().int().min(0),
  kind: z.enum(["image", "video", "audio", "document"]),
  filename: z.string(),
  mime: z.string().nullable(),
  source: z.discriminatedUnion("type", [
    z.object({ type: z.literal("bytes"), base64: z.string() }),
    z.object({ type: z.literal("url"), url: z.string() }),
  ]),
  /**
   * Short facts about THIS output that Prism needs afterwards (an ElevenLabs `generated_voice_id`, say). Never a
   * credential or a URL. Stored in the output's provenance and the asset's `metadata.generation.facts`.
   */
  facts: z.record(z.string(), z.string().max(200)).optional(),
  /** Provider-reported facts, stored as sanitized provenance. */
  reported: z.object({
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
    durationMs: z.number().int().positive().nullable(),
    fps: z.number().positive().nullable(),
  }),
});
export type ProviderOutput = z.infer<typeof providerOutputSchema>;

export const generationStatusSchema = z.object({
  state: z.enum(PROVIDER_JOB_STATES),
  providerStatus: z.string(),
  progress: z.number().min(0).max(1).nullable(),
  /** Hint for when to poll next. */
  retryAfterMs: z.number().int().positive().nullable(),
  /** Sanitized provider failure (only when state is "failed"): safe code + user-safe message. */
  failure: z
    .object({
      category: z.enum([
        "transient",
        "rate_limit",
        "provider_unavailable",
        "timeout",
        "invalid_request",
        "content_rejected",
        "auth",
        "quota",
        "permanent",
      ]),
      code: z.string(),
      message: z.string(),
    })
    .nullable()
    .optional(),
});
export type GenerationStatus = z.infer<typeof generationStatusSchema>;

export const generationResultSchema = z.object({
  outputs: z.array(providerOutputSchema).min(1),
  provenance: z.object({
    provider: id,
    model: id,
    providerJobId: id,
    providerRequestId: z.string().nullable(),
    providerModelVersion: z.string().nullable(),
    seed: z.number().int().nullable(),
    startedAt: iso.nullable(),
    completedAt: iso.nullable(),
    actualDurationMs: z.number().int().nullable(),
    actualResolution: resolutionSchema.nullable(),
    actualFps: z.number().positive().nullable(),
    finishReason: z.string(),
    /** Which references / inputs the adapter really used (so ignored inputs are always visible). */
    usedInputs: z.array(z.string()),
    /** Normalized settings as sent. Never contains credentials or signed URLs. */
    settings: z.record(z.string(), z.unknown()),
    metadata: z.record(z.string(), z.unknown()),
  }),
  cost: z.object({
    amount: z.number().min(0).nullable(),
    currency: z.string().length(3),
    basis: z.string(),
    units: z.number().min(0).nullable(),
  }),
});
export type GenerationResult = z.infer<typeof generationResultSchema>;

export const GENERATION_ERROR_CATEGORIES = [
  "transient",
  "rate_limit",
  "provider_unavailable",
  "timeout",
  "invalid_request",
  "content_rejected",
  "auth",
  "quota",
  "permanent",
] as const;
export type GenerationErrorCategory = (typeof GENERATION_ERROR_CATEGORIES)[number];

export interface CostEstimate {
  amount: number | null;
  currency: string;
  basis: string;
  units: number | null;
}

// ───────────────────────── Persistent entities ─────────────────────────

export const JOB_STATUSES = [
  "queued",
  "submitting",
  "submitted",
  "processing",
  "ingesting",
  "succeeded",
  "failed",
  "cancel_requested",
  "cancelled",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const CANCEL_OUTCOMES = ["local_only", "confirmed", "not_supported", "failed"] as const;
export type CancelOutcome = (typeof CANCEL_OUTCOMES)[number];

/** Operational, mutable execution state. One row per execution of an attempt. */
export const generationJobSchema = z.object({
  id,
  projectId: id,
  attemptId: id,
  provider: id,
  model: id,
  status: z.enum(JOB_STATUSES),
  providerJobId: z.string().nullable(),
  providerStatus: z.string(),
  idempotencyKey: z.string(),
  queuePriority: z.number().int(),
  attemptCount: z.number().int().min(0),
  maxAttempts: z.number().int().positive(),
  pollCount: z.number().int().min(0),
  nextRunAt: iso,
  submittedAt: iso.nullable(),
  startedAt: iso.nullable(),
  completedAt: iso.nullable(),
  failedAt: iso.nullable(),
  cancelledAt: iso.nullable(),
  cancelRequestedAt: iso.nullable(),
  cancelOutcome: z.enum(CANCEL_OUTCOMES).nullable(),
  leaseOwner: z.string().nullable(),
  leaseToken: z.string().nullable(),
  leaseExpiresAt: iso.nullable(),
  heartbeatAt: iso.nullable(),
  lastPolledAt: iso.nullable(),
  lastErrorCode: z.string().nullable(),
  lastErrorCategory: z.enum(GENERATION_ERROR_CATEGORIES).nullable(),
  lastErrorMessage: z.string(),
  estimatedCost: z.number().min(0).nullable(),
  actualCost: z.number().min(0).nullable(),
  currency: z.string().length(3),
  createdBy: z.string().nullable(),
  /**
   * The Film waiting list (docs/film-waiting-list.md): a job confirmed and paid-for-on-start that waits on the server
   * for one of the project's slots. Not counted as active for the project's limit, never claimed (its `nextRunAt` is
   * far away) until the worker releases it, oldest first, when a slot is free. Absent before migration 0077: false.
   */
  waitingForSlot: z.boolean().default(false),
  createdAt: iso,
  updatedAt: iso,
});
export type GenerationJob = z.infer<typeof generationJobSchema>;

/** Ordered output of an attempt. The Asset row holds the bytes' metadata; this holds its role. */
export const generationOutputSchema = z.object({
  id,
  projectId: id,
  attemptId: id,
  assetId: id,
  role: z.enum(OUTPUT_ROLES),
  position: z.number().int().min(0),
  provenance: z.record(z.string(), z.unknown()),
  createdAt: iso,
});
export type GenerationOutput = z.infer<typeof generationOutputSchema>;

export const generationCostSchema = z.object({
  id,
  projectId: id,
  attemptId: id,
  jobId: z.string().nullable(),
  provider: id,
  model: id,
  kind: z.enum(["estimated", "actual", "unknown"]),
  amount: z.number().min(0).nullable(),
  currency: z.string().length(3),
  basis: z.string(),
  units: z.number().min(0).nullable(),
  recordedAt: iso,
});
export type GenerationCost = z.infer<typeof generationCostSchema>;

export const generationEventSchema = z.object({
  id,
  projectId: id,
  jobId: id,
  attemptId: id,
  at: iso,
  fromStatus: z.string().nullable(),
  toStatus: z.string(),
  note: z.string(),
});
export type GenerationEvent = z.infer<typeof generationEventSchema>;

export const REVIEW_STATUSES = ["unreviewed", "approved", "rejected"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const REJECTION_CATEGORIES = [
  "identity_drift",
  "wrong_wardrobe",
  "wrong_set",
  "wrong_camera",
  "bad_motion",
  "extra_person",
  "bad_anatomy",
  "bad_lip_sync",
  "bad_audio",
  "timing",
  "artifact",
  "other",
] as const;
export type RejectionCategory = (typeof REJECTION_CATEGORIES)[number];

export const REJECTION_LABELS: Record<RejectionCategory, string> = {
  identity_drift: "Identity drift",
  wrong_wardrobe: "Wrong wardrobe",
  wrong_set: "Wrong set",
  wrong_camera: "Wrong camera",
  bad_motion: "Bad motion",
  extra_person: "Extra person",
  bad_anatomy: "Bad anatomy",
  bad_lip_sync: "Bad lip sync",
  bad_audio: "Bad audio",
  timing: "Timing",
  artifact: "Artifact",
  other: "Other",
};
