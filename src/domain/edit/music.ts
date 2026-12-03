import type { EditBackground, EditMusic, EpisodeEdit } from "./model";
import { editTimeline } from "./timeline";

/**
 * Music (docs/music.md): where each scene's music plays in an edit. A piece starts with each RUN of the items it lies
 * under and is cut at the run's end, fading out over the last second (half the run when shorter). Consecutive scenes
 * that share one piece are ONE run: the music carries on across their cut, never restarting. It plays from its own
 * start, so a piece shorter than the run simply ends.
 *
 * Backgrounds (docs/sound.md): each scene's background over each run of its items, REPEATED end to end (each piece is
 * made to loop without a seam), faded out briefly at the run's end.
 */

/** How loud music plays under the lines and the sounds (about -14 dB). */
export const MUSIC_VOLUME = 0.2;
/** How long the music fades out at the end of its run. */
export const MUSIC_FADE_MS = 1000;

/** How loud a scene's background plays (about -12 dB), below the lines and a shot's effects. */
export const BACKGROUND_VOLUME = 0.25;
/** How long a scene's background fades out at the end of its run. */
export const BACKGROUND_FADE_MS = 400;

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
  return runsOf(edit, edit.music ?? [], sceneOf, true, MUSIC_FADE_MS);
}

/** Each run of a scene's background (one per stretch of that scene's items), before it is repeated to fill the run. */
export function backgroundRuns(
  edit: Pick<EpisodeEdit, "items" | "titles" | "editRate"> & { ambience?: EditBackground[] },
  sceneOf: (shotId: string) => string | null,
): Array<MusicRun & { pieceMs: number }> {
  const piece = new Map((edit.ambience ?? []).map((b) => [b.sceneId, b.durationMs]));
  return runsOf(edit, edit.ambience ?? [], sceneOf, false, BACKGROUND_FADE_MS).map((r) => ({
    ...r,
    pieceMs: piece.get(r.sceneId) ?? 0,
  }));
}

/**
 * A background run as the copies of its piece laid end to end (the last cut at the run's end, and the only one that
 * fades). A piece of unknown length plays once.
 */
export function backgroundCopies(
  run: MusicRun & { pieceMs: number },
): Array<{ startMs: number; endMs: number; fadeMs: number }> {
  const out: Array<{ startMs: number; endMs: number; fadeMs: number }> = [];
  const step = run.pieceMs >= 1000 ? run.pieceMs : run.endMs - run.startMs;
  for (let t = run.startMs; t < run.endMs - 0.5 && out.length < 1000; t += step)
    out.push({ startMs: t, endMs: Math.min(run.endMs, t + step), fadeMs: 0 });
  const last = out[out.length - 1];
  if (last) last.fadeMs = Math.min(run.fadeMs, Math.floor(last.endMs - last.startMs));
  return out;
}

function runsOf(
  edit: Pick<EpisodeEdit, "items" | "titles" | "editRate">,
  entries: ReadonlyArray<EditMusic>,
  sceneOf: (shotId: string) => string | null,
  acrossScenes: boolean,
  fadeMax: number,
): MusicRun[] {
  const by = new Map<string, EditMusic>(entries.map((m) => [m.sceneId, m]));
  if (by.size === 0) return [];
  const runs: MusicRun[] = [];
  let open: MusicRun | null = null;
  for (const t of editTimeline(edit as Pick<EpisodeEdit, "items" | "titles" | "editRate">).items) {
    const sceneId = sceneOf(t.item.shotId);
    const m: EditMusic | undefined = sceneId ? by.get(sceneId) : undefined;
    // the same scene, or (music) a next scene that shares the same piece: the run goes on
    if (
      open &&
      (open.sceneId === sceneId ||
        (acrossScenes && m && m.attemptId === open.attemptId && m.assetId === open.assetId))
    ) {
      open.endMs = t.endMs;
      continue;
    }
    if (open) runs.push(open);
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
  return runs.map((r) => ({ ...r, fadeMs: Math.min(fadeMax, Math.floor((r.endMs - r.startMs) / 2)) }));
}

/** The music's gain at `ms` of its run: full, then down to 0 over the fade at the run's end. */
export const musicFadeGain = (run: Pick<MusicRun, "endMs" | "fadeMs">, ms: number): number =>
  run.fadeMs <= 0 ? 1 : Math.min(1, Math.max(0, (run.endMs - ms) / run.fadeMs));
