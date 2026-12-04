import type { SubjectAttemptView } from "@/data/generation-repository";
import type { EditBackground, EpisodeEdit } from "@/domain/edit/model";
import { sceneLengthFor } from "@/domain/music";
import type { Episode, ProjectData } from "@/domain/schemas";
import { backgroundDescriptionFor, backgroundLengthFor } from "@/domain/sound";
import { backgroundAvailability } from "@/generation/background-submission";
import { soundFailureText } from "./episode-sounds";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";

/**
 * A BACKGROUND FOR EACH SCENE (docs/sound.md): one smoothly looping ambience made for the scene and repeated under the
 * whole scene in the Episode Edit, so the background does not change at every cut. A scene plays its own newest
 * finished background; the edit pins the exact one it lays under the scene (a newer one never rewrites an edit).
 */
export interface BackgroundScene {
  id: string;
  number: string;
  heading: string;
  /** how long the scene is */
  sceneMs: number;
  /** how long its piece is made (the scene, at most 30 s: a longer scene repeats it) */
  pieceMs: number;
  /** every shot has its clip (else the length may change) */
  filmed: boolean;
  description: string;
  defaultDescription: string;
  current: { attemptId: string; url: string } | null;
  making: boolean;
  /** …on the server's waiting list: the worker starts it as a slot frees up (docs/film-waiting-list.md) */
  waiting: boolean;
  failed: string | null;
}

export interface EpisodeBackgroundState {
  scenes: BackgroundScene[];
  unavailable: string | null;
  atOnce: number;
  activeInProject: number;
}

export const backgroundInFlight = (v: SubjectAttemptView) =>
  v.attempt.status === "queued" || v.attempt.status === "running";
const audioOf = (v: SubjectAttemptView) =>
  (v.outputs.find((o) => o.output.role === "primary") ?? v.outputs[0])?.asset;
const pieceMsOf = (v: SubjectAttemptView) => {
  const ms = Number(v.attempt.request?.durationMs);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
};

/** Every background of the project, newest first, by scene. */
export async function backgroundsByScene(projectId: string): Promise<Map<string, SubjectAttemptView[]>> {
  const views = await (await getGenerationRepo({ startInlineWorker: false })).listAmbienceAttempts(projectId);
  const by = new Map<string, SubjectAttemptView[]>();
  for (const v of views) {
    const id = v.attempt.ambienceSceneId;
    if (id) by.set(id, [...(by.get(id) ?? []), v]);
  }
  return by;
}

/** A scene's newest finished background (attempt, audio file, piece length), or null. */
export function currentBackground(views: SubjectAttemptView[]): EditBackground | null {
  for (const v of views) {
    const a = v.attempt.status === "succeeded" ? audioOf(v) : undefined;
    if (a && v.attempt.ambienceSceneId)
      return {
        sceneId: v.attempt.ambienceSceneId,
        attemptId: v.attempt.id,
        assetId: a.id,
        durationMs: pieceMsOf(v),
      };
  }
  return null;
}

/** The scenes of an Episode that have shots, in order. */
export const episodeScenes = (data: ProjectData, episodeId: string) =>
  data.scenes
    .filter((s) => s.episodeId === episodeId && data.shots.some((x) => x.sceneId === s.id))
    .sort((a, b) => a.order - b.order);

export async function episodeBackgroundState(
  data: ProjectData,
  episode: Episode,
): Promise<EpisodeBackgroundState> {
  const generation = await getGenerationRepo({ startInlineWorker: false });
  const [by, active] = await Promise.all([
    backgroundsByScene(data.project.id),
    generation.listActiveProjectJobs(data.project.id),
  ]);
  const can = backgroundAvailability(getRegistry());
  const scenes = episodeScenes(data, episode.id).map((scene): BackgroundScene => {
    const mine = by.get(scene.id) ?? [];
    const now = currentBackground(mine);
    const newest = mine[0] ?? null;
    const length = sceneLengthFor(data, scene.id);
    const fallback = backgroundDescriptionFor(data, scene);
    return {
      id: scene.id,
      number: scene.sceneNumber,
      heading: scene.slugline,
      sceneMs: length.ms,
      pieceMs: backgroundLengthFor(length.ms),
      filmed: length.filmed,
      description: (newest?.attempt.prompt || "").trim() || fallback,
      defaultDescription: fallback,
      current: now ? { attemptId: now.attemptId, url: `/api/assets/${now.assetId}` } : null,
      making: mine.some(backgroundInFlight),
      waiting: mine.some((v) => backgroundInFlight(v) && !!v.job?.waitingForSlot),
      failed:
        newest && (newest.attempt.status === "failed" || newest.attempt.status === "cancelled")
          ? soundFailureText(newest)
          : null,
    };
  });
  return {
    scenes,
    unavailable: can.ok ? null : can.reason,
    atOnce: getGenerationConfig().limits.maxActivePerProject,
    activeInProject: active.length,
  };
}

/** null when backgrounds cannot be read (before migration 0076 the column does not exist): the page says so. */
export async function episodeBackgroundStateOrNull(data: ProjectData, episode: Episode) {
  try {
    return await episodeBackgroundState(data, episode);
  } catch (err) {
    console.error("[episode-background] the backgrounds could not be read", { episodeId: episode.id, err });
    return null;
  }
}

/** Each scene's CURRENT background, as an edit pins it. Empty before 0076 or when it cannot be read. */
export async function currentBackgroundsOf(data: ProjectData, episodeId: string): Promise<EditBackground[]> {
  try {
    const by = await backgroundsByScene(data.project.id);
    return data.scenes
      .filter((s) => s.episodeId === episodeId)
      .sort((a, b) => a.order - b.order)
      .flatMap((scene) => {
        const b = currentBackground(by.get(scene.id) ?? []);
        return b && b.durationMs > 0 ? [b] : [];
      });
  } catch {
    return [];
  }
}

/** Whether the edit's backgrounds already are the scenes' current ones. */
export const sameBackgrounds = (edit: Pick<EpisodeEdit, "ambience">, now: EditBackground[]): boolean => {
  const key = (m: EditBackground[]) =>
    JSON.stringify(
      [...m]
        .sort((a, b) => a.sceneId.localeCompare(b.sceneId))
        .map((x) => [x.sceneId, x.attemptId, x.assetId, x.durationMs]),
    );
  return key(edit.ambience ?? []) === key(now);
};
