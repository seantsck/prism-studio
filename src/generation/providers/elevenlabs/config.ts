import { providerEnvName } from "../../config";

/**
 * ElevenLabs as Prism's voice provider (docs/voices.md). Facts from ElevenLabs' own documentation (read 2026-12-02):
 *   - Speech: POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}, header `xi-api-key`, JSON {text, model_id},
 *     query `output_format` (mp3_44100_128 on every paid plan); returns the audio bytes.
 *   - Voice design: POST /v1/text-to-voice/design, JSON {voice_description, model_id (`eleven_ttv_v3`), text
 *     (100 to 1,000 characters)}; returns `previews[]` of {audio_base_64, generated_voice_id, media_type,
 *     duration_secs}.
 *   - Keep a designed voice: POST /v1/text-to-voice, JSON {voice_name, voice_description, generated_voice_id};
 *     returns {voice_id}.
 *   - Models: `eleven_v4` (90+ languages, Japanese included). API price published at $0.08 per 1,000 characters for
 *     Eleven v4 (elevenlabs.io/pricing/api, as reported on 2026-10-13); plan credits are spent first.
 *   - No idempotency key is documented: an ambiguous call is never re-sent (the worker's resubmission guard).
 *
 * PRICING LIVES HERE ONLY. A different price is one configuration change (`PRISM_STUDIO_ELEVENLABS_USD_PER_1K_CHARS`).
 */
export const ELEVENLABS_PROVIDER_ID = "elevenlabs";
export const ELEVENLABS_SECRET_ENV = providerEnvName(ELEVENLABS_PROVIDER_ID, "api_key");
/** The one Prism model id: speech and voice design both go through it (the operation follows the request's purpose). */
export const ELEVENLABS_MODEL_ID = "eleven-v4";
/** ElevenLabs' own model ids, per operation. */
export const ELEVENLABS_TTS_MODEL = "eleven_v4";
export const ELEVENLABS_DESIGN_MODEL = "eleven_ttv_v3";
export const ELEVENLABS_OUTPUT_FORMAT = "mp3_44100_128";
export const ELEVENLABS_API_BASE = "https://api.elevenlabs.io";
export const ELEVENLABS_DEFAULT_USD_PER_1K_CHARS = 0.08;
export const ELEVENLABS_PRICING_VERSION = "elevenlabs-api-v4-2026-10-13";
/** What ElevenLabs reads per speech request (v4: 10,000); a line is far shorter. */
export const ELEVENLABS_MAX_TEXT_CHARS = 5_000;
/** Voice design sample text: ElevenLabs requires 100 to 1,000 characters. */
export const ELEVENLABS_DESIGN_TEXT_MIN = 100;
export const ELEVENLABS_DESIGN_TEXT_MAX = 1_000;
export const ELEVENLABS_DESCRIPTION_MAX = 1_000;
/** Voice design returns this many samples. */
export const ELEVENLABS_DESIGN_PREVIEWS = 3;
export const ELEVENLABS_PRIVACY_SHORT =
  "Spoken by ElevenLabs. The line's text (and, for a new voice, its description) is sent to ElevenLabs.";

/**
 * Sound (docs/sound.md): POST /v1/sound-generation, JSON {text, duration_seconds (0.5 to 30), loop, prompt_influence
 * (0 to 1, default 0.3)}, query `output_format`; returns the audio bytes. API price published at $0.12 per minute of
 * sound (elevenlabs.io/pricing/api, read 2026-12-03); plan credits are spent first. One configuration change
 * (`PRISM_STUDIO_ELEVENLABS_SOUND_USD_PER_MIN`) if it differs.
 */
export const ELEVENLABS_DEFAULT_SOUND_USD_PER_MIN = 0.12;
export const ELEVENLABS_SOUND_PRICING_VERSION = "elevenlabs-api-sound-2026-12-03";
export const ELEVENLABS_SOUND_MIN_S = 0.5;
export const ELEVENLABS_SOUND_MAX_S = 30;
/** How literally the sound follows its description (ElevenLabs' default is 0.3; a shot's notes are meant literally). */
export const ELEVENLABS_SOUND_PROMPT_INFLUENCE = 0.5;
export const ELEVENLABS_SOUND_TEXT_MAX = 1_000;

/** The configured price per minute of sound (USD). Invalid or missing overrides fall back to the published price. */
export function elevenLabsSoundUsdPerMin(env: Record<string, string | undefined>): number {
  const raw = env.PRISM_STUDIO_ELEVENLABS_SOUND_USD_PER_MIN?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 10 ? n : ELEVENLABS_DEFAULT_SOUND_USD_PER_MIN;
}

/** USD for `seconds` of sound, rounded up to a hundredth of a cent. */
export function elevenLabsSoundUsdFor(seconds: number, usdPerMin: number): number {
  return Math.ceil((Math.max(0, seconds) / 60) * usdPerMin * 10_000) / 10_000;
}

/**
 * Music (docs/music.md): POST /v1/music, JSON {prompt, music_length_ms (3,000 to 600,000), force_instrumental}, query
 * `output_format`; returns the audio bytes. API price published at $0.15 per minute (elevenlabs.io/pricing/api, read
 * 2026-12-03); plan credits are spent first. One configuration change (`PRISM_STUDIO_ELEVENLABS_MUSIC_USD_PER_MIN`).
 */
export const ELEVENLABS_DEFAULT_MUSIC_USD_PER_MIN = 0.15;
export const ELEVENLABS_MUSIC_PRICING_VERSION = "elevenlabs-api-music-2026-12-03";
export const ELEVENLABS_MUSIC_MIN_MS = 3_000;
/** ElevenLabs allows 10 minutes; a scene's underscore is capped at 5 so one call stays inside the worker's time. */
export const ELEVENLABS_MUSIC_MAX_MS = 300_000;
export const ELEVENLABS_MUSIC_TEXT_MAX = 1_000;

export function elevenLabsMusicUsdPerMin(env: Record<string, string | undefined>): number {
  const raw = env.PRISM_STUDIO_ELEVENLABS_MUSIC_USD_PER_MIN?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 10 ? n : ELEVENLABS_DEFAULT_MUSIC_USD_PER_MIN;
}

/** The configured price per 1,000 characters (USD). Invalid or missing overrides fall back to the published price. */
export function elevenLabsUsdPer1kChars(env: Record<string, string | undefined>): number {
  const raw = env.PRISM_STUDIO_ELEVENLABS_USD_PER_1K_CHARS?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 5 ? n : ELEVENLABS_DEFAULT_USD_PER_1K_CHARS;
}

/** USD for `chars` characters, rounded up to a hundredth of a cent. */
export function elevenLabsUsdFor(chars: number, usdPer1k: number): number {
  return Math.ceil((Math.max(0, chars) / 1000) * usdPer1k * 10_000) / 10_000;
}
