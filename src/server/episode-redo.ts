import "server-only";
import { framedShotIds, episodeShots } from "@/domain/shot-ready";
import type { CreatorDirection } from "@/domain/generation/prompt-plan";
import type { Episode, ProjectData } from "@/domain/schemas";
import { shotPath } from "@/lib/paths";
import { previewUrl } from "@/lib/utils";
import { pictureTries, shotPictureEngines } from "./episode-frames";
import { getGenerationConfig, getGenerationRepo } from "./generation";

/**
 * REDO PICTURES (docs/redo-pictures.md), the read side: every Shot of the Episode that has its picture, with who is in
 * it, so the creator can name the ones to draw again and say why. Prices are asked for when the creator has chosen
 * (`quoteRedo`), not worked out for every Shot on every page read.
 */
export interface RedoShot {
  id: string;
  code: string;
  title: string;
  href: string;
  pictureUrl: string | null;
  cast: Array<{ id: string; name: string }>;
  /** a picture of it is being made now (or waits its turn on the server) */
  redoing: boolean;
  /** …waiting its turn on the server's list (docs/film-waiting-list.md) */
  waiting: boolean;
  /**
   * its newest try finished a moment ago but is not the Shot's picture yet (the picture is still being stored, or it is
   * put in place on the next read): the page keeps refreshing until it is
   */
  finishing: boolean;
  /** the newest try failed (why, in a few words) */
  failed: string | null;
  /** what the newest picture of it was asked to change, if anything */
  lastNote: string | null;
}

export interface EpisodeRedoState {
  scenes: Array<{ id: string; number: string; heading: string; shots: RedoShot[] }>;
  engines: Array<{ value: string; label: string; paid: boolean; test: boolean }>;
  suggested: string;
  atOnce: number;
  activeInProject: number;
}

/** how long a finished try that is not yet the Shot's picture keeps the page refreshing */
const FINISHING_MS = 10 * 60_000;

const noteOf = (settings: unknown): string | null => {
  const d = (settings as { creatorDirection?: CreatorDirection } | null)?.creatorDirection;
  return d?.kind === "additional" && d.text ? d.text : null;
};

export async function episodeRedoState(data: ProjectData, episode: Episode): Promise<EpisodeRedoState> {
  const generation = await getGenerationRepo({ startInlineWorker: false });
  // the waiting list too: a picture waiting for a slot on the server is shown as such
  const all = await generation.listActiveProjectJobs(data.project.id, { withWaiting: true });
  const active = all.filter((j) => !j.waitingForSlot);
  const jobs = new Set(all.map((j) => j.attemptId));
  const waitingTries = new Set(all.filter((j) => j.waitingForSlot).map((j) => j.attemptId));
  const framed = framedShotIds(data);
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const frames = new Map((data.productionFrames ?? []).map((f) => [f.id, f]));
  const chosen = new Map((data.productionFrameSelections ?? []).map((x) => [x.shotId, x.productionFrameId]));
  const chosenAt = new Map((data.productionFrameSelections ?? []).map((x) => [x.shotId, x.selectedAt]));
  const recent = new Date(Date.now() - FINISHING_MS).toISOString();
  const names = new Map(data.characters.map((c) => [c.id, c.name]));
  const scenes = data.scenes.filter((s) => s.episodeId === episode.id).sort((a, b) => a.order - b.order);
  const shots = episodeShots(data, episode.id).filter((s) => framed.has(s.id));

  const engines = shotPictureEngines();
  // the engine the Episode's pictures were made with, newest first; else the first paid engine offered
  const used = data.attempts
    .filter((a) => shots.some((s) => s.id === a.shotId) && a.status === "succeeded")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((a) => `${a.provider}/${a.model}`)
    .find((v) => engines.some((e) => e.value === v));
  const suggested = used ?? engines.find((e) => e.paid && !e.test)?.value ?? engines[0]?.value ?? "";

  return {
    scenes: scenes
      .map((scene) => ({
        id: scene.id,
        number: scene.sceneNumber,
        heading: scene.slugline,
        shots: shots
          .filter((s) => s.sceneId === scene.id)
          .map((shot) => {
            const tries = pictureTries(data, shot.id);
            const newest = tries[0] ?? null;
            const frame = frames.get(chosen.get(shot.id) ?? "");
            return {
              id: shot.id,
              code: shot.shotCode,
              title: shot.title,
              href: shotPath(data.project.slug, episode.slug, shot.id),
              pictureUrl: previewUrl(assets.get(frame?.assetId ?? "")),
              cast: [...new Set(shot.characters.map((c) => c.characterId))].flatMap((id) =>
                names.has(id) ? [{ id, name: names.get(id)! }] : [],
              ),
              redoing: tries.some((a) => jobs.has(a.id) || a.status === "queued" || a.status === "running"),
              waiting: tries.some((a) => waitingTries.has(a.id)),
              finishing:
                !!newest &&
                newest.status === "succeeded" &&
                newest.createdAt >= recent &&
                frame?.sourceGenerationAttemptId !== newest.id &&
                (chosenAt.get(shot.id) ?? "") < newest.createdAt,
              failed:
                newest && (newest.status === "failed" || newest.status === "cancelled")
                  ? "The last try did not finish."
                  : null,
              lastNote: newest ? noteOf(newest.modelSettings) : null,
            };
          }),
      }))
      .filter((s) => s.shots.length > 0),
    engines,
    suggested,
    atOnce: getGenerationConfig().limits.maxActivePerProject,
    activeInProject: active.length,
  };
}

export async function episodeRedoStateOrNull(
  data: ProjectData,
  episode: Episode,
): Promise<EpisodeRedoState | null> {
  try {
    return await episodeRedoState(data, episode);
  } catch (err) {
    console.error("[episode-redo] the redo box could not be read", { episodeId: episode.id, err });
    return null;
  }
}
