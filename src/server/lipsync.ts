import "server-only";
import { buildShotContext } from "@/domain/context";
import { animationFreshness } from "@/domain/generation/animation";
import type { Episode, GenerationAttempt, ProjectData } from "@/domain/schemas";
import { episodeShots } from "@/domain/shot-ready";
import { dialogueTimelineOf, lipSyncAvailability, lipSyncSourceOf } from "@/generation/lipsync-submission";
import { SYNC_LIPSYNC_MODEL, SYNC_PROVIDER_ID, syncUsdPerSecond } from "@/generation/providers/sync/config";
import { clipTries } from "./episode-clips";
import { getRegistry } from "./generation";

/**
 * LIP SYNC ON THE CLIP (docs/lip-sync-dub.md), the read side for the Film page: the filmed Shots whose clip has lines,
 * whether each clip's mouths were already redrawn, a try on the way or a try that failed, and what fixing costs.
 */
export interface LipSyncShot {
  id: string;
  code: string;
  clipMs: number;
  lines: number;
  /** the provider cost of fixing it now (USD) */
  usd: number;
  /** the Shot's clip is a lip-synced one already */
  done: boolean;
  /** a lip sync of its clip is being made */
  making: boolean;
  /** the newest lip sync of its current clip failed: why */
  failed: string | null;
}

export interface LipSyncState {
  available: { ok: true } | { ok: false; reason: string };
  usdPerSecond: number;
  shots: LipSyncShot[];
}

const inFlight = (a: GenerationAttempt) => a.status === "queued" || a.status === "running";

export function lipSyncState(data: ProjectData, episode: Episode): LipSyncState {
  const registry = getRegistry();
  const usdPerSecond = syncUsdPerSecond(process.env);
  const shots: LipSyncShot[] = [];
  for (const shot of episodeShots(data, episode.id)) {
    if (shot.generation.noClip || shot.audio.dialogueLineIds.length === 0) continue;
    const tries = clipTries(data, shot.id);
    const current = tries.find((a) => a.approved);
    if (!current || current.status !== "succeeded" || !current.outputAssetId) continue;
    if (animationFreshness(buildShotContext(data, shot.id), current).status !== "fresh") continue;
    const clipMs = Math.round(current.durationMs ?? Number(current.request?.durationMs) ?? 0);
    if (!(clipMs > 0)) continue;
    const done = current.provider === SYNC_PROVIDER_ID && current.model === SYNC_LIPSYNC_MODEL;
    const timeline = dialogueTimelineOf(current.packageSnapshot, clipMs);
    if (!timeline && !done) continue;
    const ofCurrent = tries.filter((a) => lipSyncSourceOf(a) === current.id);
    const newest = ofCurrent[0];
    shots.push({
      id: shot.id,
      code: shot.shotCode,
      clipMs,
      lines: shot.audio.dialogueLineIds.length,
      usd: Math.round(Math.ceil(clipMs / 1000) * usdPerSecond * 10_000) / 10_000,
      done,
      making: ofCurrent.some(inFlight),
      failed: newest && newest.status === "failed" ? "The last try did not finish." : null,
    });
  }
  return { available: lipSyncAvailability(registry), usdPerSecond, shots };
}

export function lipSyncStateOrNull(data: ProjectData, episode: Episode): LipSyncState | null {
  try {
    return lipSyncState(data, episode);
  } catch (err) {
    console.error("[lipsync] could not be worked out", { episodeId: episode.id, err });
    return null;
  }
}
