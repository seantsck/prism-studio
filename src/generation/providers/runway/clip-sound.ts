import type { CostEstimate, GenerationModel, GenerationRequest } from "@/domain/generation/schemas";
import { RUNWAY_PRICING, RUNWAY_PROVIDER_ID } from "./config";

/**
 * SOUND FROM THE CLIP (docs/clip-sound.md): Runway's video-to-audio (`POST /v1/video_to_audio`, model
 * `mirelo_sfx_2_0`, SDK 4.31 `VideoToAudioCreateParams`). The engine watches the Shot's finished clip and makes its
 * effects, timed to what happens on screen. It returns audio only; the clip is never changed. A Shot's sound made this
 * way is used exactly like one made from words (docs/sound.md): under the lines, ducked by the mix.
 */
export const RUNWAY_CLIP_SOUND = "mirelo_sfx_2_0" as const;
/** Runway's price table (docs.dev.runwayml.com/guides/pricing, read 2026-12-05): 2 credits a second, rounded up. */
export const CLIP_SOUND_CREDITS_PER_SECOND = 2;
/** The clip a sound is made from (an input asset of the attempt). */
export const CLIP_SOUND_OPTION = "prismClipAssetId";
/** Longest clip this sends (Studio's clips are at most 30 s; the engine takes far more). */
export const CLIP_SOUND_MAX_SECONDS = 60;

export const isClipSound = (modelId: string) => modelId === RUNWAY_CLIP_SOUND;

export function clipSoundModel(maxConcurrency = 1): GenerationModel {
  return {
    provider: RUNWAY_PROVIDER_ID,
    modelId: RUNWAY_CLIP_SOUND,
    displayName: "Sound from the clip (Mirelo SFX 2.0)",
    description: "Watches a finished clip and makes its sound effects, timed to the action on screen.",
    kind: "real",
    lifecycle: "active",
    capabilities: {
      modalities: ["voice"],
      references: {
        textPrompt: true,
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
        referenceAudio: false,
        keyframesExcludeReferences: false,
      },
      video: null,
      image: null,
      audio: {
        nativeDialogueAudio: false,
        audioConditioning: false,
        lipSync: false,
        referenceAudio: false,
        soundGeneration: true,
      },
      operational: {
        mode: "async",
        polling: true,
        webhook: false,
        cancellation: true,
        idempotency: false,
        maxConcurrency,
        recommendedPollIntervalMs: 5_000,
        jobTimeoutMs: 10 * 60_000,
        rateLimitNotes: "Runway account usage tier dependent.",
      },
      commercial: {
        pricing: "per_second",
        currency: "USD",
        costUnit: "second of audio",
        unitCost: CLIP_SOUND_CREDITS_PER_SECOND * RUNWAY_PRICING.usdPerCredit,
      },
    },
  } as GenerationModel;
}

const clipOf = (r: GenerationRequest) => {
  const v = r.providerOptions[CLIP_SOUND_OPTION];
  return typeof v === "string" && v ? v : null;
};

export function validateClipSound(r: GenerationRequest): string[] {
  const errors: string[] = [];
  if (r.modality !== "voice") errors.push("Sound from the clip makes sound only.");
  if (r.purpose !== "shot_sound") errors.push("Sound from the clip makes a shot's sound only.");
  if (!clipOf(r)) errors.push("The shot has no clip to make its sound from.");
  if (r.durationMs == null || r.durationMs < 1000)
    errors.push("The clip is too short to make its sound from.");
  else if (r.durationMs > CLIP_SOUND_MAX_SECONDS * 1000)
    errors.push(`A clip longer than ${CLIP_SOUND_MAX_SECONDS} s is not sent.`);
  return errors;
}

export function estimateClipSound(r: GenerationRequest): CostEstimate {
  if (r.durationMs == null)
    return { amount: null, currency: RUNWAY_PRICING.currency, basis: "duration unknown", units: null };
  const credits = Math.ceil((r.durationMs / 1000) * CLIP_SOUND_CREDITS_PER_SECOND);
  return {
    amount: Math.round(credits * RUNWAY_PRICING.usdPerCredit * 10_000) / 10_000,
    currency: RUNWAY_PRICING.currency,
    basis: `${CLIP_SOUND_CREDITS_PER_SECOND} credits/s × ${(r.durationMs / 1000).toFixed(1)} s (rounded up)`,
    units: credits,
  };
}

/** The request body (`VideoToAudioCreateParams`): one variant, sound effects only, never the clip's speech. */
export function clipSoundBody(r: GenerationRequest, videoUri: string): Record<string, unknown> {
  const text = r.prompt.positive.trim();
  return {
    model: RUNWAY_CLIP_SOUND,
    videoUri,
    duration: Math.round((r.durationMs ?? 0) / 100) / 10,
    format: "wav",
    numVariants: 1,
    preserveSpeech: false,
    negativePrompt: "speech, voices, dialogue, music",
    ...(text ? { promptText: text.slice(0, 1000) } : {}),
  };
}

export const clipAssetOf = clipOf;
