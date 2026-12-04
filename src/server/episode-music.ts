import type { SubjectAttemptView } from "@/data/generation-repository";
import type { EditMusic, EpisodeEdit } from "@/domain/edit/model";
import { MUSIC_MAX_MS, musicDescriptionFor, sceneLengthFor, scenesLengthFor } from "@/domain/music";
import type { Episode, ProjectData, Scene } from "@/domain/schemas";
import { musicAvailability } from "@/generation/music-submission";
import { isMusicPlanRequest, parseMusicPlan, type MusicPlan, type MusicPlanScene } from "@/domain/music-plan";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";
import { quoteMusicPlan } from "./series-start";
import { getWritingRepo } from "./story";

/**
 * MUSIC FOR EACH SCENE (docs/music.md). A scene is silent unless it has music: the newest finished piece made for it
 * (for it alone, or for a run of scenes starting earlier that includes it), or the music it names (any finished music
 * of the project: "same music as scene N"), unless it is set to silence. Consecutive scenes playing the same piece hear
 * it carry on across the cut.
 * The Episode Edit pins the exact music it lays under each scene; newer music never rewrites an edit.
 */
export interface MusicScene {
  id: string;
  number: string;
  heading: string;
  /** how long its music is made (the scene's length) */
  lengthMs: number;
  /** every shot has its clip (else the length may change) */
  filmed: boolean;
  /** the scene is longer than one piece can be */
  cut: boolean;
  description: string;
  defaultDescription: string;
  /** what plays now: its own, another scene's, or nothing */
  choice: "own" | "other" | "silent";
  current: { attemptId: string; url: string; durationMs: number | null; fromScene: string | null } | null;
  /** its own newest finished music, whether chosen or not */
  own: { attemptId: string; url: string } | null;
  /** the scenes after it that its own newest piece is also made for (their numbers) */
  covers: string[];
  /** how far a piece made from this scene can reach: each later scene of the episode, with the run's length */
  reach: Array<{ id: string; number: string; ms: number }>;
  making: boolean;
  /** …on the server's waiting list: the worker starts it as a slot frees up (docs/film-waiting-list.md) */
  waiting: boolean;
  failed: string | null;
}

export interface EpisodeMusicState {
  scenes: MusicScene[];
  /** the episode's music style, sent with every piece ("" = none) */
  style: string;
  /** finished music the scenes can share: whose it is, and which */
  shareable: Array<{ sceneId: string; number: string; attemptId: string }>;
  unavailable: string | null;
  atOnce: number;
  activeInProject: number;
  /** Prism's suggestion for the whole episode (src/domain/music-plan.ts): what asking costs, and the newest answer */
  suggestion: MusicSuggestion;
}

export interface MusicSuggestion {
  quote:
    { ok: true; model: string; label: string; paid: boolean; usd: number } | { ok: false; reason: string };
  /** the newest suggestion asked for, while it is neither used nor discarded */
  request: { id: string; status: string; plan: MusicPlan | null } | null;
}

/** The episode's scenes as the music suggestion sees them: those with shots, in order, with their lengths. */
export function musicPlanScenes(data: ProjectData, episode: Episode): MusicPlanScene[] {
  return data.scenes
    .filter((s) => s.episodeId === episode.id && data.shots.some((x) => x.sceneId === s.id))
    .sort((a, b) => a.order - b.order)
    .map((s) => ({
      id: s.id,
      number: s.sceneNumber,
      heading: s.slugline,
      ms: sceneLengthFor(data, s.id).ms,
    }));
}

async function musicSuggestion(data: ProjectData, episode: Episode): Promise<MusicSuggestion> {
  const scenes = musicPlanScenes(data, episode);
  const q = quoteMusicPlan(episode, scenes, data);
  let latest:
    Awaited<ReturnType<Awaited<ReturnType<typeof getWritingRepo>>["listProposals"]>>[number] | null = null;
  const writing = await getWritingRepo();
  for (const session of await writing.listSessions(data.project.id, episode.id))
    for (const p of await writing.listProposals(data.project.id, session.id))
      if (isMusicPlanRequest(p.instruction, episode.id) && (!latest || p.createdAt > latest.createdAt))
        latest = p;
  const open = latest && latest.status !== "rejected" && latest.status !== "accepted" ? latest : null;
  const byId = new Map(data.scenes.map((s) => [s.id, s]));
  return {
    quote: q.ok
      ? { ok: true, model: q.model, label: q.label, paid: q.paid, usd: q.usd }
      : { ok: false, reason: q.reason },
    request: open
      ? {
          id: open.id,
          status: open.status,
          plan:
            open.status === "ready" && open.result
              ? parseMusicPlan(open.result.ideas, scenes, (id) => musicDescriptionFor(byId.get(id)!, data))
              : null,
        }
      : null,
  };
}

const inFlight = (v: SubjectAttemptView) => v.attempt.status === "queued" || v.attempt.status === "running";
const audioOf = (v: SubjectAttemptView) =>
  (v.outputs.find((o) => o.output.role === "primary") ?? v.outputs[0])?.asset;

export function musicFailureText(v: SubjectAttemptView): string {
  const code = v.job?.lastErrorCode ?? "";
  if (code === "elevenlabs_http_401" || code === "elevenlabs_http_403")
    return "ElevenLabs refused: the key may lack the Music permission. Turn it on for the key in ElevenLabs, then try again.";
  if (code === "elevenlabs_quota_exceeded")
    return "The ElevenLabs account has no credits left this month. Add credits or upgrade the plan in ElevenLabs.";
  return v.job?.lastErrorMessage || "The last try did not finish.";
}

const snapshotOf = (v: SubjectAttemptView) => (v.attempt.packageSnapshot ?? {}) as Record<string, unknown>;
/** The words the creator wrote for a piece (what was sent, without the episode's style). */
const wordsOf = (v: SubjectAttemptView) =>
  typeof snapshotOf(v).text === "string" ? String(snapshotOf(v).text) : v.attempt.prompt;
/** The later scenes a piece was made for, besides its own. */
export const coversOf = (v: SubjectAttemptView): string[] => {
  const c = snapshotOf(v).coverSceneIds;
  return Array.isArray(c) ? c.filter((x): x is string => typeof x === "string") : [];
};
const madeFor = (v: SubjectAttemptView, sceneId: string) =>
  v.attempt.musicSceneId === sceneId || coversOf(v).includes(sceneId);

/** Every music attempt of the project, newest first, and by scene. */
export async function musicAttempts(projectId: string) {
  const views = await (await getGenerationRepo({ startInlineWorker: false })).listMusicAttempts(projectId);
  const by = new Map<string, SubjectAttemptView[]>();
  for (const v of views) {
    const id = v.attempt.musicSceneId;
    if (id) by.set(id, [...(by.get(id) ?? []), v]);
  }
  return { views, by };
}

/** The finished music a scene plays (with the attempt and its file), or null: silent. */
export function musicOfScene(
  scene: Scene,
  views: SubjectAttemptView[],
): { view: SubjectAttemptView; assetId: string } | null {
  if (scene.musicSilent) return null;
  const finished = (v: SubjectAttemptView | undefined) => {
    const a = v && v.attempt.status === "succeeded" ? audioOf(v) : undefined;
    return v && a ? { view: v, assetId: a.id } : null;
  };
  if (scene.musicAttemptId) return finished(views.find((v) => v.attempt.id === scene.musicAttemptId));
  // the newest finished piece made for it: its own, or one made for a run of scenes that includes it
  for (const v of views) {
    if (!madeFor(v, scene.id)) continue;
    const f = finished(v);
    if (f) return f;
  }
  return null;
}

export async function episodeMusicState(data: ProjectData, episode: Episode): Promise<EpisodeMusicState> {
  const generation = await getGenerationRepo({ startInlineWorker: false });
  const [{ views, by }, active] = await Promise.all([
    musicAttempts(data.project.id),
    generation.listActiveProjectJobs(data.project.id),
  ]);
  const can = musicAvailability(getRegistry());
  const sceneNumber = new Map(data.scenes.map((s) => [s.id, s.sceneNumber]));
  const scenes = data.scenes
    .filter((s) => s.episodeId === episode.id && data.shots.some((x) => x.sceneId === s.id))
    .sort((a, b) => a.order - b.order);
  const shareable: EpisodeMusicState["shareable"] = [];
  const rows = scenes.map((scene, i): MusicScene => {
    const mine = by.get(scene.id) ?? [];
    const reach: MusicScene["reach"] = [];
    for (let k = i + 1; k < scenes.length; k++) {
      const ids = scenes.slice(i, k + 1).map((x) => x.id);
      const run = scenesLengthFor(data, ids);
      if (run.cut || run.ms >= MUSIC_MAX_MS) break;
      reach.push({ id: scenes[k]!.id, number: scenes[k]!.sceneNumber, ms: run.ms });
    }
    const own = mine.find((v) => v.attempt.status === "succeeded" && audioOf(v));
    if (own) shareable.push({ sceneId: scene.id, number: scene.sceneNumber, attemptId: own.attempt.id });
    const current = musicOfScene(scene, views);
    const newest = mine[0] ?? null;
    const length = sceneLengthFor(data, scene.id);
    const fallback = musicDescriptionFor(scene, data);
    const fromScene = current ? (current.view.attempt.musicSceneId ?? null) : null;
    return {
      id: scene.id,
      number: scene.sceneNumber,
      heading: scene.slugline,
      lengthMs: length.ms,
      filmed: length.filmed,
      cut: length.cut,
      description: (newest ? wordsOf(newest) : "").trim() || fallback,
      defaultDescription: fallback,
      choice: !current ? "silent" : fromScene === scene.id ? "own" : "other",
      current: current
        ? {
            attemptId: current.view.attempt.id,
            url: `/api/assets/${current.assetId}`,
            durationMs: (current.view.attempt.request?.durationMs as number | null | undefined) ?? null,
            fromScene: fromScene && fromScene !== scene.id ? (sceneNumber.get(fromScene) ?? null) : null,
          }
        : null,
      own: own ? { attemptId: own.attempt.id, url: `/api/assets/${audioOf(own)!.id}` } : null,
      covers: own ? coversOf(own).map((id) => sceneNumber.get(id) ?? "?") : [],
      reach,
      making: views.some((v) => inFlight(v) && madeFor(v, scene.id)),
      waiting: views.some((v) => inFlight(v) && madeFor(v, scene.id) && !!v.job?.waitingForSlot),
      failed:
        newest && (newest.attempt.status === "failed" || newest.attempt.status === "cancelled")
          ? musicFailureText(newest)
          : null,
    };
  });
  return {
    scenes: rows,
    style: episode.musicStyle ?? "",
    shareable,
    unavailable: can.ok ? null : can.reason,
    atOnce: getGenerationConfig().limits.maxActivePerProject,
    activeInProject: active.length,
    suggestion: await musicSuggestion(data, episode).catch((err: unknown) => {
      console.error("[episode-music] the music suggestion could not be read", { episodeId: episode.id, err });
      return {
        quote: { ok: false as const, reason: "Prism's suggestion cannot be read right now." },
        request: null,
      };
    }),
  };
}

/** null when the music cannot be read (before migration 0075 the column does not exist): the page says so. */
export async function episodeMusicStateOrNull(data: ProjectData, episode: Episode) {
  try {
    return await episodeMusicState(data, episode);
  } catch (err) {
    console.error("[episode-music] the music could not be read", { episodeId: episode.id, err });
    return null;
  }
}

/** Each scene of the Episode's CURRENT music, as an edit pins it. Empty before 0075 or when it cannot be read. */
export async function currentMusicOf(data: ProjectData, episodeId: string): Promise<EditMusic[]> {
  try {
    const { views } = await musicAttempts(data.project.id);
    return data.scenes
      .filter((s) => s.episodeId === episodeId)
      .sort((a, b) => a.order - b.order)
      .flatMap((scene) => {
        const m = musicOfScene(scene, views);
        return m ? [{ sceneId: scene.id, attemptId: m.view.attempt.id, assetId: m.assetId }] : [];
      });
  } catch {
    return [];
  }
}

/** Whether the edit's music already is the scenes' current music (same scenes, same pieces). */
export const sameMusic = (edit: Pick<EpisodeEdit, "music">, music: EditMusic[]): boolean => {
  const key = (m: EditMusic[]) =>
    JSON.stringify(
      [...m]
        .sort((a, b) => a.sceneId.localeCompare(b.sceneId))
        .map((x) => [x.sceneId, x.attemptId, x.assetId]),
    );
  return key(edit.music ?? []) === key(music);
};
