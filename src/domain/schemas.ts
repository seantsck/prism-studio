import { z } from "zod";
import { locationVisualBibleSchema } from "./location-visual-bible";
import {
  GENERATION_MODALITIES,
  REJECTION_CATEGORIES,
  REVIEW_STATUSES,
  promptPlanSchema,
} from "./generation/schemas";

/**
 * Prism Studio domain schemas. Provider-agnostic and storage-agnostic.
 * TS shapes are camelCase; the SQL migrations use snake_case and the future
 * Supabase adapter owns the mapping.
 */

const id = z.string().min(1);
const nullableId = id.nullable();
const text = z.string();
const iso = z.string();

// ───────────────────────── Enumerations ─────────────────────────

export const PROJECT_TYPES = ["series", "film", "short"] as const;
export const PRODUCTION_STATUSES = [
  "development",
  "pre_production",
  "production",
  "post_production",
  "complete",
] as const;
export const ASSET_TYPES = [
  "image",
  "video",
  "audio",
  "document",
  "3d",
  "waveform",
  "reference",
  /** raw machine data (e.g. spatial control rasters): never an image, never previewed as one */
  "data",
] as const;
export const ASSET_SOURCES = [
  "upload",
  "generated",
  "sketch",
  "3d_preview",
  "recording",
  "import",
  "seed",
  "extracted",
  "3d_render",
  "storyboard",
  "provider_output",
  "derived",
  "local_previs",
] as const;
/** What an asset is FOR (type says what it is). Drives the library filters and storage conventions. */
export const ASSET_PURPOSES = [
  "identity_ref",
  "look_ref",
  "location_ref",
  "prop_ref",
  "storyboard",
  "performance_audio",
  "reference_audio",
  "generation_input",
  "generation_output",
  "video_reference",
  "document",
  "waveform",
  "model_3d",
  "other",
  /** depth / object-id / Character-mask rasters (Phase 2F M2C) */
  "spatial_control",
  /** a reconstructed spatial environment such as a Gaussian splat (Phase 2F M2D.1) */
  "spatial_reconstruction",
  /** a still uploaded as a Shot's Production Frame (Phase 2G.1); promoted frames reuse their existing Asset */
  "production_frame",
  /** a final rendered Episode MP4 (Phase 5B-V4); immutable, one per completed render */
  "episode_render",
] as const;
export const STORAGE_PROVIDERS = ["none", "local", "supabase"] as const;
export const DURATION_SOURCES = ["server_metadata", "browser_hint", "manual", "seed"] as const;
export const IDENTITY_SLOTS = ["front", "three_quarter", "profile", "full_body", "additional"] as const;
export const TAKE_SOURCES = ["human_recording", "generated_voice", "temp_voice"] as const;
export const DURATION_MODES = ["manual", "derived_from_performance"] as const;
export const SHOT_STATUSES = [
  "draft",
  "prepping",
  "ready",
  "generating",
  "review",
  "approved",
  "locked",
] as const;
export const FRAME_SOURCES = ["upload", "generated", "3d_preview", "sketch"] as const;
export const MODALITIES = ["video", "image", "image_to_video", "audio"] as const;
/** EXECUTION outcome of an attempt (mirrors its job). Review is a separate field: see REVIEW_STATUSES. */
export const ATTEMPT_STATUSES = ["queued", "running", "succeeded", "failed", "cancelled"] as const;
export const INT_EXT = ["INT", "EXT", "INT/EXT"] as const;
export const PACES = ["very_slow", "slow", "natural", "fast", "very_fast"] as const;
export const VOLUMES = ["whisper", "quiet", "normal", "loud", "shout"] as const;

// ───────────────────────── Project & Bible ─────────────────────────

export const projectSchema = z.object({
  id,
  userId: id,
  title: text.min(1),
  slug: text.min(1),
  projectType: z.enum(PROJECT_TYPES),
  description: text,
  genre: text,
  tone: text,
  defaultLanguage: text,
  productionStatus: z.enum(PRODUCTION_STATUSES),
  /**
   * Explicit owner classification, never inferred from the slug: production (default), benchmark (a model or
   * provider benchmark / synthetic fixture) or test (infrastructure / UI test project). Reviews and winners of
   * non-production projects persist and work normally, but their records are excluded from production
   * model-performance aggregates and routing recommendations (see domain/generation/performance). `library` (0065):
   * the account's own Characters made outside any story (one such project per account, never listed among projects).
   */
  purpose: z.enum(["production", "benchmark", "test", "library"]).default("production"),
  createdAt: iso,
  updatedAt: iso,
});
export type Project = z.infer<typeof projectSchema>;

export const bibleSchema = z.object({
  projectId: id,
  premise: text,
  genre: text,
  tone: text,
  visualStyle: text,
  cinematographyRules: z.array(text),
  colorLanguage: text,
  aspectRatio: text,
  defaultFrameRate: z.number().positive(),
  dialogueLanguageStrategy: text,
  subtitleStrategy: text,
  audioPhilosophy: text,
  canonFacts: z.array(text),
  continuityRules: z.array(text),
  /** Forbidden changes / generator guardrails. Injected verbatim into every generation package. */
  guardrails: z.array(text),
  /**
   * Optional explicit production format. `aspectRatio` remains the canonical statement of the frame; pixel
   * dimensions are only recorded when someone decides them (never invented). All null by default.
   */
  deliveryWidth: z.number().int().positive().nullable().default(null),
  deliveryHeight: z.number().int().positive().nullable().default(null),
  targetCodec: text.nullable().default(null),
  audioSampleRate: z.number().int().positive().nullable().default(null),
  updatedAt: iso,
});
export type ProjectBible = z.infer<typeof bibleSchema>;

// ───────────────────────── Assets ─────────────────────────

export const assetSchema = z.object({
  // identity
  id,
  projectId: id,
  /** Auth user that created the asset (null for seeded/system assets). */
  createdBy: nullableId,
  type: z.enum(ASSET_TYPES),
  purpose: z.enum(ASSET_PURPOSES),
  source: z.enum(ASSET_SOURCES),
  // storage
  name: text,
  originalFilename: text,
  storageProvider: z.enum(STORAGE_PROVIDERS),
  bucket: text.nullable(),
  /** Key inside the bucket/provider. Null = placeholder (not yet uploaded). */
  objectPath: text.nullable(),
  // technical metadata (server-read wherever possible)
  mime: text.nullable(),
  byteSize: z.number().int().nonnegative().nullable(),
  checksum: text.nullable(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  frameRate: z.number().positive().nullable(),
  sampleRate: z.number().int().positive().nullable(),
  channels: z.number().int().positive().nullable(),
  // production
  tags: z.array(text),
  notes: text,
  /** Free-form technical metadata (codec, loudness…). */
  metadata: z.record(z.string(), z.unknown()),
  createdAt: iso,
  updatedAt: iso,
});
export type Asset = z.infer<typeof assetSchema>;

// ───────────────────────── Characters ─────────────────────────

/** How big a part is: a lead, a supporting role, or a minor part / extra. */
export const PART_SIZES = ["lead", "supporting", "minor"] as const;
export type PartSize = (typeof PART_SIZES)[number];

export const characterSchema = z.object({
  id,
  projectId: id,
  name: text.min(1),
  role: text,
  description: text,
  personality: text,
  behaviorNotes: text,
  physicalDescription: text,
  continuityRules: z.array(text),
  signatureBehavior: text,
  relationshipNotes: text,
  /** In the Trash since (migration 0064). Absent = not stored (never trashed, or the column is not there yet). */
  trashedAt: iso.nullable().optional(),
  /**
   * How big the part is in this project (migration 0067): what "Fill in with Prism" writes and which fields matter.
   * Null / absent = not chosen (treated as a lead). Never copied with the Character: each project chooses its own.
   */
  partSize: z.enum(PART_SIZES).nullable().optional(),
  /**
   * The Character this one was merged into (migration 0068). Set when a merge sends it to the Trash, cleared when it is
   * restored. Its pictures (generation records never change hands) show on that Character. Absent = never merged, or
   * the column is not there yet.
   */
  mergedIntoId: id.nullable().optional(),
  /**
   * The art style it is drawn in (migration 0070), as the creator wrote it ("anime", "3D animated film"): its pictures
   * are illustrations in that style, not photographs. Null / absent = drawn as before.
   */
  artStyle: text.nullable().optional(),
  /**
   * The Character whose photos show who this one is (migration 0070): an animated Character made from a real one takes
   * its likeness from that Character's photos while it has none of its own. Null / absent = none.
   */
  likenessFromId: id.nullable().optional(),
  /**
   * The Actor that plays this Character (migration 0071): a Character of the account's library project, whose reference
   * pictures are copied into this project so the Character's pictures have the Actor's face. Null / absent = none.
   */
  actorId: id.nullable().optional(),
  createdAt: iso,
  updatedAt: iso,
});
export type Character = z.infer<typeof characterSchema>;

export const identityRefSchema = z.object({
  id,
  characterId: id,
  slot: z.enum(IDENTITY_SLOTS),
  assetId: nullableId,
  label: text,
  metadata: z.record(z.string(), z.unknown()),
  locked: z.boolean(),
});
export type IdentityRef = z.infer<typeof identityRefSchema>;

export const lookSchema = z.object({
  id,
  projectId: id,
  characterId: id,
  episodeId: nullableId,
  name: text.min(1),
  wardrobe: text,
  shoes: text,
  jewelry: text,
  hair: text,
  makeup: text,
  grooming: text,
  bodyNotes: text,
  accessories: text,
  referenceAssetIds: z.array(id),
  locked: z.boolean(),
});
export type CharacterLook = z.infer<typeof lookSchema>;

export const voiceProfileSchema = z.object({
  id,
  projectId: id,
  characterId: id,
  name: text.min(1),
  language: text,
  locale: text,
  provider: text,
  providerVoiceId: text.nullable(),
  description: text,
  pitchNotes: text,
  timbreNotes: text,
  accent: text,
  speakingStyle: text,
  emotionalRange: text,
  pronunciationRules: z.array(text),
  sampleAssetIds: z.array(id),
  locked: z.boolean(),
  /**
   * An extra's voice (migration 0073, docs/voices.md): the scene whose speaker this is, for a part named for what someone
   * is ("Student"), spoken by different people in different scenes. Absent / null: the Character's own voice.
   */
  sceneId: nullableId.optional(),
  /** the newest voice attempt of this speaker the voice accounts for (migration 0073); absent before it */
  sourceAttemptId: nullableId.optional(),
});
export type VoiceProfile = z.infer<typeof voiceProfileSchema>;

// ───────────────────────── Locations / Props ─────────────────────────

export const locationSchema = z.object({
  id,
  projectId: id,
  name: text.min(1),
  description: text,
  geography: text,
  zones: z.array(z.object({ id, name: text, description: text })),
  entrances: z.array(z.object({ id, name: text, description: text })),
  lighting: text,
  recurringProps: z.array(text),
  referenceAssetIds: z.array(id),
  locked: z.boolean(),
  /**
   * Phase 5B-I5: the Location Visual Bible (canonical identity + designated establishing views, plates and variants).
   * Optional: absent (or `{}`) is an empty Visual Bible, and every package / fingerprint is then unchanged.
   */
  visualBible: locationVisualBibleSchema.optional(),
  /** Extension points kept from before the 3D Set existed; the 3D Set itself lives in `location_scene_documents`. */
  set3d: z
    .object({
      modelAssetId: nullableId,
      cameraRigs: z.array(z.record(z.string(), z.unknown())),
      blockingMarkers: z.array(z.record(z.string(), z.unknown())),
      lightRigs: z.array(z.record(z.string(), z.unknown())),
    })
    .nullable(),
  /** In the Trash since (migration 0064). Absent = not stored (never trashed, or the column is not there yet). */
  trashedAt: iso.nullable().optional(),
});
export type Location = z.infer<typeof locationSchema>;

export const propSchema = z.object({
  id,
  projectId: id,
  name: text.min(1),
  description: text,
  referenceAssetIds: z.array(id),
  locked: z.boolean(),
});
export type Prop = z.infer<typeof propSchema>;

// ───────────────────────── Episodes / Scenes ─────────────────────────

export const episodeSchema = z.object({
  id,
  projectId: id,
  number: z.number().int().positive(),
  slug: text.min(1),
  title: text.min(1),
  synopsis: text,
  scriptText: text,
  order: z.number().int(),
  /**
   * The length the creator wants, in minutes on screen (migration 0061). Absent (undefined) = not stored (no length,
   * or the column is not there yet): never written. null = no length.
   */
  targetMinutes: z.number().int().min(1).max(600).nullable().optional(),
  /**
   * One line of style added to every piece of music composed for the episode (migration 0076, docs/music.md), so
   * pieces made separately sound like one score. Absent = not stored (never written); "" = no style.
   */
  musicStyle: z.string().max(300).optional(),
  createdAt: iso,
  updatedAt: iso,
});
export type Episode = z.infer<typeof episodeSchema>;

export const sceneSchema = z.object({
  id,
  projectId: id,
  episodeId: id,
  sceneNumber: text,
  slugline: text,
  intExt: z.enum(INT_EXT),
  locationId: nullableId,
  timeOfDay: text,
  summary: text,
  dramaticPurpose: text,
  emotionEntering: text,
  emotionLeaving: text,
  /** Line range in the episode script (1-based, inclusive). */
  scriptRange: z.object({ startLine: z.number().int(), endLine: z.number().int() }).nullable(),
  characterIds: z.array(id),
  propIds: z.array(id),
  continuityNotes: text,
  order: z.number().int(),
  /**
   * Music (migration 0075, docs/music.md): the scene's chosen music (any finished music of the project: "same music as
   * scene N"); absent / null = its own newest music. `musicSilent`: no music. Both absent on a database before 0075 and
   * never written unless set, so code before it keeps working.
   */
  musicAttemptId: nullableId.optional(),
  musicSilent: z.boolean().optional(),
});
export type Scene = z.infer<typeof sceneSchema>;

// ───────────────────────── Dialogue & Performance ─────────────────────────

export const waveformSchema = z.object({
  version: z.literal(1),
  sampleCount: z.number().int().nonnegative(),
  /** Normalised 0..1 peak amplitude per bucket. */
  peaks: z.array(z.number().min(0).max(1)),
  durationMs: z.number().int().nonnegative(),
});
export type Waveform = z.infer<typeof waveformSchema>;

export const dialogueLineSchema = z.object({
  id,
  projectId: id,
  episodeId: id,
  sceneId: id,
  /** Null for non-principal speakers; `speakerLabel` then carries the cue. */
  characterId: nullableId,
  speakerLabel: text,
  originalText: text,
  language: text,
  translation: text.nullable(),
  pronunciationNotes: text,
  dramaticContext: text,
  subtext: text,
  /** Approved dialogue is locked; script sync and AI revision must not alter it. */
  locked: z.boolean(),
  order: z.number().int(),
  /** Source range in the episode script (1-based, inclusive). Null for hand-created lines. */
  sourceStartLine: z.number().int().nullable(),
  sourceEndLine: z.number().int().nullable(),
});
export type DialogueLine = z.infer<typeof dialogueLineSchema>;

/** A stable-ID action paragraph of the script. Shots reference these, never copy them. */
export const actionBlockSchema = z.object({
  id,
  projectId: id,
  episodeId: id,
  sceneId: id,
  text,
  order: z.number().int(),
  startLine: z.number().int().nullable(),
  endLine: z.number().int().nullable(),
});
export type ActionBlock = z.infer<typeof actionBlockSchema>;

export const performanceDirectionSchema = z.object({
  id,
  dialogueLineId: id,
  emotion: text,
  objective: text,
  subtext: text,
  intensity: z.number().int().min(0).max(100),
  pace: z.enum(PACES),
  volume: z.enum(VOLUMES),
  pauses: text,
  breaths: text,
  emphasisNotes: text,
  physicalBehaviorNotes: text,
});
export type PerformanceDirection = z.infer<typeof performanceDirectionSchema>;

export const performanceTakeSchema = z.object({
  id,
  projectId: id,
  dialogueLineId: id,
  characterId: nullableId,
  voiceProfileId: nullableId,
  sourceType: z.enum(TAKE_SOURCES),
  audioAssetId: nullableId,
  durationMs: z.number().int().positive(),
  /** Where durationMs came from; server-read metadata outranks a browser hint. */
  durationSource: z.enum(DURATION_SOURCES),
  waveform: waveformSchema.nullable(),
  transcript: text,
  takeNumber: z.number().int().positive(),
  notes: text,
  rating: z.number().int().min(0).max(5),
  selected: z.boolean(),
  /** Archived takes keep their history but are hidden and can never be canonical. */
  archived: z.boolean(),
  createdAt: iso,
});
export type PerformanceTake = z.infer<typeof performanceTakeSchema>;

// ───────────────────────── Shots ─────────────────────────

const shotCharacterSchema = z.object({
  characterId: id,
  lookId: nullableId,
  performanceNotes: text,
  expression: text,
  posture: text,
  gestures: text,
  physicalInteractions: text,
});
export type ShotCharacter = z.infer<typeof shotCharacterSchema>;

const compositionSchema = z.object({
  framing: text,
  shotSize: text,
  aspectRatio: text,
  cameraPosition: text,
  cameraHeight: text,
  cameraAngle: text,
  lens: text,
  aperture: text,
  movement: text,
  movementSpeed: text,
  notes: text,
});

const spatialSchema = z.object({
  locationId: nullableId,
  setZone: text,
  subjectBlocking: text,
  /** Abstract marks, e.g. {label:"Yumeko", x:0.3, y:0.6}; real coordinates arrive with 3D sets. */
  marks: z.array(z.object({ label: text, x: z.number(), y: z.number(), notes: text })),
  facingDirection: text,
  eyelines: text,
  screenDirection: text,
  entryPoint: text,
  exitPoint: text,
  backgroundActivity: text,
});

const continuitySchema = z.object({
  previousShotId: nullableId,
  wardrobe: text,
  hair: text,
  makeup: text,
  jewelry: text,
  props: text,
  lighting: text,
  weather: text,
  timeOfDay: text,
  vehicleInPlay: z.boolean(),
  vehicleOrientation: text,
  /** Explicit visible character count; generators must not add people. */
  characterCount: z.number().int().min(0).nullable(),
  geography: text,
});

const actionSchema = z.object({
  beats: z.array(z.object({ id, order: z.number().int(), atMs: z.number().int().min(0), description: text })),
  beginningPose: text,
  endingPose: text,
});

const audioSchema = z.object({
  dialogueLineIds: z.array(id),
  preRollMs: z.number().int().min(0),
  postRollMs: z.number().int().min(0),
  interLineGapMs: z.number().int().min(0),
  ambience: text,
  foley: text,
  musicCue: text,
  silenceRequirements: text,
});

const lightingSchema = z.object({
  keyDirection: text,
  fill: text,
  practicals: text,
  colorTemperature: text,
  mood: text,
  referenceAssetId: nullableId,
});

const constraintsSchema = z.object({
  hard: z.array(text),
  negative: z.array(text),
  forbiddenObjects: z.array(text),
  forbiddenPeople: z.array(text),
  forbiddenActions: z.array(text),
  generatorNotes: text,
});

const generationPrefsSchema = z.object({
  modality: z.enum(MODALITIES),
  provider: text.nullable(),
  model: text.nullable(),
  referenceAssetIds: z.array(id),
  startFrameAssetId: nullableId,
  endFrameAssetId: nullableId,
  referenceVideoAssetId: nullableId,
  referenceAudioAssetId: nullableId,
  resolution: text,
  fps: z.number().positive(),
  /**
   * Manual production intent about the FINAL frame: what must survive a crop ("Yumeko's eyes inside the crop",
   * "keep the doorway fully visible"). Not part of any freshness part: it informs the adaptation plan only.
   */
  protectedComposition: z.array(text).default([]),
  /**
   * No clip for this Shot: its picture is held for its length in the edit and the render (a cut to black, a title
   * card, a still insert), so it is never sent to a video engine. Not part of any freshness part.
   */
  noClip: z.boolean().default(false),
  /**
   * The Shot is one part of a long Shot that was split (docs/shot-splits.md): the original's id (part 1 IS the
   * original), which part, of how many. Kept in the generation JSON (no column, no migration). Not a freshness part.
   */
  splitFrom: z
    .object({ shotId: id, part: z.number().int().min(1), of: z.number().int().min(2) })
    .optional(),
});

const scriptSourcesSchema = z.object({
  actionBlockIds: z.array(id),
  dialogueLineIds: z.array(id),
});

const approvalSchema = z.object({
  storyboardApproved: z.boolean(),
  performanceApproved: z.boolean(),
  continuityApproved: z.boolean(),
});

export const shotSchema = z.object({
  id,
  projectId: id,
  episodeId: id,
  sceneId: id,
  shotCode: text.min(1),
  title: text.min(1),
  storyBeat: text,
  dramaticPurpose: text,
  order: z.number().int(),
  status: z.enum(SHOT_STATUSES),
  targetDurationMs: z.number().int().min(0).nullable(),
  durationMode: z.enum(DURATION_MODES),
  composition: compositionSchema,
  spatial: spatialSchema,
  characters: z.array(shotCharacterSchema),
  propIds: z.array(id),
  continuity: continuitySchema,
  action: actionSchema,
  audio: audioSchema,
  lighting: lightingSchema,
  constraints: constraintsSchema,
  generation: generationPrefsSchema,
  /** Script content this shot was made from (traceability + coverage). */
  scriptSources: scriptSourcesSchema,
  approval: approvalSchema,
  createdAt: iso,
  updatedAt: iso,
});
export type Shot = z.infer<typeof shotSchema>;

// ───────────────────────── Storyboard / Generation / Continuity ─────────────────────────

export const storyboardFrameSchema = z.object({
  id,
  projectId: id,
  shotId: id,
  assetId: nullableId,
  version: z.number().int().positive(),
  source: z.enum(FRAME_SOURCES),
  notes: text,
  approved: z.boolean(),
  /** Fingerprint of the shot's visual inputs at approval time; compare to detect a stale storyboard. */
  approvedFingerprint: text.nullable(),
  /** Per-part fingerprints + derived duration at approval time (see domain/fingerprint.ts). */
  approvedSnapshot: z.object({ parts: z.record(z.string(), z.string()), durationMs: z.number() }).nullable(),
  approvedAt: iso.nullable(),
  createdAt: iso,
});
export type StoryboardFrame = z.infer<typeof storyboardFrameSchema>;

export const generationAttemptSchema = z.object({
  id,
  projectId: id,
  shotId: id,
  attemptNumber: z.number().int().positive(),
  provider: text,
  model: text,
  modality: z.enum(MODALITIES),
  prompt: text,
  negativePrompt: text,
  /** Frozen GenerationPackage at attempt time. History is never rewritten. */
  packageSnapshot: z.record(z.string(), z.unknown()),
  /** Fingerprint of that package (also inside the snapshot's provenance). Immutable. */
  packageFingerprint: text,
  modelSettings: z.record(z.string(), z.unknown()),
  inputAssetIds: z.array(id),
  outputAssetId: nullableId,
  costUsd: z.number().min(0).nullable(),
  durationMs: z.number().int().nullable(),
  status: z.enum(ATTEMPT_STATUSES),
  /** Review is independent of execution: a successful generation is not an approved shot. */
  reviewStatus: z.enum(REVIEW_STATUSES).default("unreviewed"),
  rejectionCategories: z.array(z.enum(REJECTION_CATEGORIES)).default([]),
  reviewedAt: iso.nullable().default(null),
  rejectionReason: text,
  notes: text,
  /** Equals reviewStatus === "approved" (enforced by a DB check). At most one per shot. */
  approved: z.boolean(),
  /** New-taxonomy modality the request was compiled for (null for manually logged legacy attempts). */
  requestModality: z.enum(GENERATION_MODALITIES).nullable().default(null),
  /** Frozen PromptPlan / normalized request / compatibility report at submission. Immutable. */
  promptPlan: promptPlanSchema.nullable().default(null),
  request: z.record(z.string(), z.unknown()).nullable().default(null),
  compatibility: z.record(z.string(), z.unknown()).nullable().default(null),
  /** Ignored-feature ids the user explicitly acknowledged before submitting. */
  acknowledgedIgnored: z.array(text).default([]),
  /**
   * Frozen GenerationAdaptationPlan (Phase 2C): how production framing/duration were adapted to this
   * provider. Null for attempts created before it existed ("No adaptation plan recorded"): never back-filled.
   */
  adaptationPlan: z.record(z.string(), z.unknown()).nullable().default(null),
  createdBy: nullableId.default(null),
  createdAt: iso,
});
export type GenerationAttempt = z.infer<typeof generationAttemptSchema>;

/**
 * Phase 5B-I1: an attempt whose subject is a Character or a Location instead of a Shot (migration 0051). Same row,
 * same job / worker / outputs / costs; `shotId` is null and exactly one of `characterId` / `locationId` is set. These
 * never appear in `ProjectData.attempts` (Shot history), so every Shot view is unchanged.
 */
export const subjectImageAttemptSchema = generationAttemptSchema
  .extend({
    shotId: z.null(),
    characterId: nullableId.default(null),
    locationId: nullableId.default(null),
    /**
     * A cover art image of the project itself (migration 0069): no Character or Location. Absent on every other
     * attempt (and never written for them), so a database without the column keeps working for them.
     */
    projectCover: z.boolean().optional(),
    /**
     * Voices (migration 0072, docs/voices.md): an attempt that speaks one dialogue line. Absent on every other attempt
     * (and never written for them), so a database without the column keeps working for them.
     */
    dialogueLineId: nullableId.optional(),
    /**
     * Sound (migration 0074, docs/sound.md): an attempt that is one Shot's sound (its ambience and effects). Absent on
     * every other attempt (and never written for them), so a database without the column keeps working for them.
     */
    soundShotId: nullableId.optional(),
    /** Music (migration 0075, docs/music.md): an attempt that is music made for one scene. Absent on every other. */
    musicSceneId: nullableId.optional(),
    /** A scene's background (migration 0076, docs/sound.md): one looping ambience under the whole scene. */
    ambienceSceneId: nullableId.optional(),
  })
  .refine(
    (a) => {
      const subjects = [
        a.characterId,
        a.locationId,
        a.dialogueLineId ?? null,
        a.soundShotId ?? null,
        a.musicSceneId ?? null,
        a.ambienceSceneId ?? null,
      ].filter((x) => x !== null).length;
      return a.projectCover ? subjects === 0 : subjects === 1;
    },
    {
      message:
        "a subject attempt names exactly one Character, Location, dialogue line, Shot sound, scene music or scene background, or is the project's cover art",
    },
  );
export type SubjectImageAttempt = z.infer<typeof subjectImageAttemptSchema>;

/** What the generation worker reads: any attempt, whatever its subject (the worker never uses the subject). */
export const workerAttemptSchema = generationAttemptSchema.extend({ shotId: nullableId });
export type WorkerAttempt = z.infer<typeof workerAttemptSchema>;

export const CONTINUITY_DIMENSIONS = [
  "characterIdentity",
  "wardrobe",
  "hair",
  "makeup",
  "jewelry",
  "set",
  "props",
  "lighting",
  "geography",
  "actionContinuity",
  "characterCount",
] as const;
export type ContinuityDimension = (typeof CONTINUITY_DIMENSIONS)[number];

export const continuityCheckSchema = z.object({
  id,
  projectId: id,
  shotId: id,
  attemptId: nullableId,
  kind: z.enum(["manual", "automated"]),
  overallScore: z.number().min(0).max(100).nullable(),
  scores: z.record(z.string(), z.number().min(0).max(100).nullable()),
  issues: z.array(
    z.object({ dimension: text, severity: z.enum(["minor", "major", "blocker"]), description: text }),
  ),
  reviewer: text,
  createdAt: iso,
});
export type ContinuityCheck = z.infer<typeof continuityCheckSchema>;

// ───────────────────────── Aggregate ─────────────────────────

export interface Collections {
  assets: Asset[];
  characters: Character[];
  identityRefs: IdentityRef[];
  looks: CharacterLook[];
  voiceProfiles: VoiceProfile[];
  locations: Location[];
  props: Prop[];
  episodes: Episode[];
  scenes: Scene[];
  shots: Shot[];
  dialogueLines: DialogueLine[];
  actionBlocks: ActionBlock[];
  directions: PerformanceDirection[];
  takes: PerformanceTake[];
  frames: StoryboardFrame[];
  attempts: GenerationAttempt[];
  continuityChecks: ContinuityCheck[];
}
export type CollectionName = keyof Collections;

export interface ProjectData extends Collections {
  project: Project;
  bible: ProjectBible;
  /**
   * The project's assets in the Trash (src/domain/trash.ts), set apart by the server loaders: every view reads `assets`
   * without them. Absent = none (or not loaded through the server loaders).
   */
  trashedAssets?: Asset[];
  /** The project's Characters and Locations in the Trash, set apart the same way (their own rows stay untouched). */
  trashedCharacters?: Character[];
  trashedLocations?: Location[];
  /**
   * Per-shot 3D set snapshot (Phase 2F), attached by the server loaders for shots that have a production camera.
   * Never persisted here and absent for projects without 3D sets.
   */
  spatialReferences?: Record<string, import("./previs/spatial").SpatialReference>;
  /**
   * Phase 2G.1: the Shots' immutable Production Frame history and their selection pointers, attached by the server
   * loaders (like `spatialReferences`) from the Production Frame repository, in memory and Postgres mode alike.
   * Absent = none exist. Independent of 3D sets: a project with no spatial data still has them.
   */
  productionFrames?: import("./production-frame").ProductionFrame[];
  productionFrameSelections?: import("./production-frame").ProductionFrameSelection[];
  /**
   * Phase 2G.3: every Location's immutable canonical Location Views and each Shot's ONE view selection, attached by the
   * server loaders from the Location View repository (memory and Postgres alike). Absent = none exist. No 3D involved.
   */
  locationViews?: import("./location-view").LocationView[];
  shotLocationViewSelections?: import("./location-view").LocationViewSelection[];
  /**
   * Phase 2G.4: every Character's immutable Character Continuity Locks (with their frozen reference images) and each
   * Shot Character assignment's ONE Lock selection, attached by the server loaders from the Character Continuity
   * repository (memory and Postgres alike). Absent = none exist: every Shot then reads the live Character, IdentityRefs
   * and Look exactly as before 2G.4.
   */
  characterContinuityLocks?: import("./character-continuity").CharacterContinuityLock[];
  shotCharacterContinuitySelections?: import("./character-continuity").CharacterContinuitySelection[];
}
