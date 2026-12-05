/**
 * DOWNLOAD SIZES (docs/render-copies.md). A finished episode is made at full quality (about 10 Mbps at 1080p: a
 * 15-minute episode is ~1.1 GB). Many places refuse files that big, so every render also makes smaller copies, each
 * planned from the episode's length to land UNDER its limit: the video bitrate is what the limit allows after the
 * audio, with a safety margin, capped so a short episode is not encoded at a silly rate. A copy is only made when the
 * full file is over its limit (otherwise the full file already fits), and is checked against the limit after encoding.
 *
 * Sizes are in decimal megabytes (1 MB = 1,000,000 bytes), the stricter reading of an upload limit.
 */

export type RenderCopyId = "under-500mb" | "under-400mb" | "preview";

export interface RenderCopyPreset {
  id: RenderCopyId;
  /** shown on the download button */
  label: string;
  /** output height (width follows the frame) */
  height: number;
  /** the file must come out at or under this many bytes */
  limitBytes: number;
  /** never above this video bitrate, however short the episode */
  maxVideoKbps: number;
  /** below this, the copy is not worth making (default COPY_MIN_VIDEO_KBPS) */
  minVideoKbps?: number;
}

export const MB = 1_000_000;

export const RENDER_COPY_PRESETS: readonly RenderCopyPreset[] = [
  { id: "under-500mb", label: "Under 500 MB", height: 1080, limitBytes: 500 * MB, maxVideoKbps: 8000 },
  { id: "under-400mb", label: "Under 400 MB", height: 720, limitBytes: 400 * MB, maxVideoKbps: 5000 },
  { id: "preview", label: "Small preview", height: 540, limitBytes: 150 * MB, maxVideoKbps: 1500 },
];

export const COPY_AUDIO_KBPS = 128;
/** aim this far under the limit (container overhead + the encoder's drift around its target) */
export const COPY_MARGIN = 0.92;
/** below this, a copy would look too poor to be worth making */
export const COPY_MIN_VIDEO_KBPS = 300;

export interface CopyPlan {
  preset: RenderCopyPreset;
  height: number;
  videoKbps: number;
  audioKbps: number;
}

/**
 * How to make one copy of a finished episode, or null when it is not needed (the full file already fits) or not
 * sensible (the episode is too long to look acceptable under the limit). `canvasHeight` caps the height: a copy is
 * never larger than the original.
 */
export function planCopy(
  preset: RenderCopyPreset,
  durationMs: number,
  fullBytes: number,
  canvasHeight: number,
  hasAudio: boolean,
): CopyPlan | null {
  if (fullBytes <= preset.limitBytes || durationMs <= 0) return null;
  const audioKbps = hasAudio ? COPY_AUDIO_KBPS : 0;
  const totalKbps = (preset.limitBytes * 8 * COPY_MARGIN) / (durationMs / 1000) / 1000;
  const videoKbps = Math.floor(Math.min(preset.maxVideoKbps, totalKbps - audioKbps));
  if (videoKbps < (preset.minVideoKbps ?? COPY_MIN_VIDEO_KBPS)) return null;
  return { preset, height: Math.min(preset.height, canvasHeight), videoKbps, audioKbps };
}

/** The same plan, a step smaller: used once when an encode came out over its limit. */
export const smaller = (plan: CopyPlan): CopyPlan => ({
  ...plan,
  videoKbps: Math.floor(plan.videoKbps * 0.85),
});

/** A copy as recorded on the render (RenderOutput.copies). */
export interface RenderCopy {
  id: RenderCopyId;
  label: string;
  assetId: string;
  filename: string;
  byteSize: number;
  width: number;
  height: number;
  videoKbps: number;
}
