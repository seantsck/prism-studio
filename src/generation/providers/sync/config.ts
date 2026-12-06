import { LIP_SYNC_SOURCE_OPTION } from "@/domain/generation/animation";
import { providerEnvName } from "../../config";

/**
 * LIP-SYNC DUBBING (docs/lip-sync-dub.md): Sync Labs' lipsync models redraw the mouth of an EXISTING clip to match an
 * audio track. Facts from sync.so's own documentation (read 2026-12-05):
 *   - POST https://api.sync.so/v2/generate, header `x-api-key`, optional `Idempotency-Key` (kept seven days)
 *     (sync.so/docs/api-reference/api/generate-api/create)
 *   - body `{ model, input: [{ type: "video", url }, { type: "audio", url }], options }`; models `lipsync-2`,
 *     `lipsync-2-pro`, `sync-3`; `options.sync_mode` (`cut_off` keeps the clip's length), `temperature` 0-1,
 *     `active_speaker_detection.auto_detect`
 *   - GET https://api.sync.so/v2/generate/{id}: `status` PENDING / PROCESSING / COMPLETED / NO_OP / FAILED / REJECTED,
 *     `outputUrl`, `outputDuration`, `error`, `errorCode`
 *   - local files: POST /v2/assets/upload `{ fileName, contentType, size }` → `{ uploadUrl, url }`, then a plain PUT of
 *     the bytes to `uploadUrl` (sync.so/docs/developer-guides/asset-uploads)
 *   - price per second at 25 fps: lipsync-2 $0.04-0.05 (sync.so/docs/models/lipsync); the higher end is used here
 *   - their models support human-like faces (not animals or non-humanoid characters); several speakers in frame, small
 *     faces and profiles can fail on lipsync-2 (same page)
 *
 * PRICING LIVES HERE ONLY: a different contract price is one configuration change
 * (`PRISM_STUDIO_SYNC_USD_PER_SECOND`).
 */
export const SYNC_PROVIDER_ID = "sync";
export const SYNC_LIPSYNC_MODEL = "lipsync-2";
export const SYNC_API_BASE = "https://api.sync.so";
export const SYNC_SECRET_ENV = providerEnvName(SYNC_PROVIDER_ID, "api_key");
export const SYNC_DEFAULT_USD_PER_SECOND = 0.05;
export const SYNC_PRICING_VERSION = "sync-lipsync-2-2026-12-05";
/** The clip whose mouths are redrawn (an input asset of the attempt). */
export const SYNC_CLIP_OPTION = "prismLipSyncClipAssetId";
/** The Shot's clip attempt this dub was made from (the one it replaces as the Shot's clip when it finishes). */
export const SYNC_SOURCE_OPTION = LIP_SYNC_SOURCE_OPTION;
/** Longest clip sent (Studio's clips are at most 30 s). */
export const SYNC_MAX_SECONDS = 60;

/** The configured price per second (USD). Invalid or missing overrides fall back to the documented price. */
export function syncUsdPerSecond(env: Record<string, string | undefined>): number {
  const raw = env.PRISM_STUDIO_SYNC_USD_PER_SECOND?.trim();
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 5 ? n : SYNC_DEFAULT_USD_PER_SECOND;
}
