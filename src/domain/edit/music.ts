import type { EditMusic, EpisodeEdit } from "./model";
import { editTimeline } from "./timeline";

/**
 * Music (docs/music.md): where each scene's music plays in an edit. A scene's music starts with each RUN of its items
 * (consecutive items of that scene: an intercut scene has several runs, and its music starts again with each) and is cut
 * at the run's end, fading out over the last second (half the run when shorter). It plays from its own start, so a piece
 * shorter than the run simply ends.
 */

/** How loud music plays under the lines and the sounds (about -14 dB). */
export const MUSIC_VOLUME = 0.2;
/** How long the music fades out at the end of its run. */
export const MUSIC_FADE_MS = 1000;

export interface MusicRun {
  sceneId: string;
  attemptId: string;
  assetId: string;
  startMs: number;
  endMs: number;
  /** the fade at the run's end (ms) */
  fadeMs: number;
}

export function musicRuns(
  edit: Pick<EpisodeEdit, "items" | "titles" | "music" | "editRate">,
  sceneOf: (shotId: string) => string | null,
): MusicRun[] {
  const music = new Map<string, EditMusic>((edit.music ?? []).map((m) => [m.sceneId, m]));
  if (music.size === 0) return [];
  const runs: MusicRun[] = [];
  let open: MusicRun | null = null;
  for (const t of editTimeline(edit).items) {
    const sceneId = sceneOf(t.item.shotId);
    if (open && open.sceneId === sceneId) {
      open.endMs = t.endMs;
      continue;
    }
    if (open) runs.push(open);
    const m: EditMusic | undefined = sceneId ? music.get(sceneId) : undefined;
    open = m
      ? {
          sceneId: m.sceneId,
          attemptId: m.attemptId,
          assetId: m.assetId,
          startMs: t.startMs,
          endMs: t.endMs,
          fadeMs: 0,
        }
      : null;
  }
  if (open) runs.push(open);
  return runs.map((r) => ({ ...r, fadeMs: Math.min(MUSIC_FADE_MS, Math.floor((r.endMs - r.startMs) / 2)) }));
}

/** The music's gain at `ms` of its run: full, then down to 0 over the fade at the run's end. */
export const musicFadeGain = (run: Pick<MusicRun, "endMs" | "fadeMs">, ms: number): number =>
  run.fadeMs <= 0 ? 1 : Math.min(1, Math.max(0, (run.endMs - ms) / run.fadeMs));
