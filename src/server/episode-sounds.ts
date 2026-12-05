import type { EditOp } from "@/data/episode-edit-repository";
import type { SubjectAttemptView } from "@/data/generation-repository";
import type { EditSound, EpisodeEdit } from "@/domain/edit/model";
import { clipOfShot, soundDescriptionFor, soundLengthFor } from "@/domain/sound";
import type { Episode, ProjectData, Shot } from "@/domain/schemas";
import { shotPath } from "@/lib/paths";
import { previewUrl } from "@/lib/utils";
import { soundAvailability } from "@/generation/sound-submission";
import { RUNWAY_CLIP_SOUND } from "@/generation/providers/runway/clip-sound";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";

/**
 * SOUND FOR EVERY SHOT (docs/sound.md): each filmed Shot's ambience and effects, made from its written sound notes,
 * exactly as long as its clip. A Shot's sound is its NEWEST finished sound (a redo replaces it); the Episode Edit pins
 * the exact one it lays under the clip, so a redo never rewrites an edit until "Use current" is pressed there.
 */
export interface SoundShot {
  id: string;
  code: string;
  title: string;
  href: string;
  pictureUrl: string | null;
  /** how long its clip is (null: not filmed yet) */
  clipMs: number | null;
  /** how long its sound is made (null: it waits for its clip) */
  lengthMs: number | null;
  /** the clip is longer than one sound can be: the sound ends early */
  cut: boolean;
  /** the words its current sound was made from, else what it would be made from */
  description: string;
  /** what Prism would write for it */
  defaultDescription: string;
  sound: {
    attemptId: string;
    url: string;
    durationMs: number | null;
    /** made for the clip it has now (same length, within a tenth of a second) */
    fits: boolean;
    /** made from the shot's clip (docs/clip-sound.md), not from words */
    fromClip: boolean;
  } | null;
  making: boolean;
  /** …on the server's waiting list: the worker starts it as a slot frees up (docs/film-waiting-list.md) */
  waiting: boolean;
  failed: string | null;
}

export interface EpisodeSoundsState {
  scenes: Array<{ id: string; number: string; heading: string; shots: SoundShot[] }>;
  /** null: sound can be made here; else why not, in a sentence */
  unavailable: string | null;
  /** why sound from the clip (Runway video-to-audio) cannot be made here right now; null when it can */
  clipUnavailable: string | null;
  atOnce: number;
  activeInProject: number;
}

const inFlight = (v: SubjectAttemptView) => v.attempt.status === "queued" || v.attempt.status === "running";

/** What the creator is told when the last try failed. */
export function soundFailureText(v: SubjectAttemptView): string {
  const code = v.job?.lastErrorCode ?? "";
  if (code === "elevenlabs_http_401" || code === "elevenlabs_http_403")
    return "ElevenLabs refused: the key may lack the Sound Effects permission. Turn it on for the key in ElevenLabs, then try again.";
  if (code === "elevenlabs_quota_exceeded")
    return "The ElevenLabs account has no credits left this month. Add credits or upgrade the plan in ElevenLabs.";
  return v.job?.lastErrorMessage || "The last try did not finish.";
}

export function episodeSoundShots(data: ProjectData, episodeId: string): Shot[] {
  const order = new Map(data.scenes.map((s) => [s.id, s.order]));
  return data.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => (order.get(a.sceneId) ?? 0) - (order.get(b.sceneId) ?? 0) || a.order - b.order);
}

/** Every sound attempt of the project, by Shot, newest first. */
export async function soundsByShot(projectId: string): Promise<Map<string, SubjectAttemptView[]>> {
  const views = await (await getGenerationRepo({ startInlineWorker: false })).listSoundAttempts(projectId);
  const by = new Map<string, SubjectAttemptView[]>();
  for (const v of views) {
    const id = v.attempt.soundShotId;
    if (!id) continue;
    by.set(id, [...(by.get(id) ?? []), v]);
  }
  return by;
}

/** The Shot's current sound: its newest finished one, with its audio file. */
export function currentSound(
  views: SubjectAttemptView[],
): { view: SubjectAttemptView; assetId: string } | null {
  for (const v of views) {
    if (v.attempt.status !== "succeeded") continue;
    const out = v.outputs.find((o) => o.output.role === "primary") ?? v.outputs[0];
    if (out) return { view: v, assetId: out.asset.id };
  }
  return null;
}

export async function episodeSoundsState(data: ProjectData, episode: Episode): Promise<EpisodeSoundsState> {
  const generation = await getGenerationRepo({ startInlineWorker: false });
  const [by, active] = await Promise.all([
    soundsByShot(data.project.id),
    generation.listActiveProjectJobs(data.project.id),
  ]);
  const can = soundAvailability(getRegistry());
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const frames = new Map((data.productionFrames ?? []).map((f) => [f.id, f]));
  const chosen = new Map((data.productionFrameSelections ?? []).map((x) => [x.shotId, x.productionFrameId]));
  const scenes = data.scenes.filter((s) => s.episodeId === episode.id).sort((a, b) => a.order - b.order);
  const shots = episodeSoundShots(data, episode.id);

  const rowOf = (shot: Shot): SoundShot => {
    const views = by.get(shot.id) ?? [];
    const clip = clipOfShot(data, shot.id);
    const length = soundLengthFor(clip?.durationMs ?? null);
    const current = currentSound(views);
    const newest = views[0] ?? null;
    const fallback = soundDescriptionFor(data, shot);
    const durationMs = current
      ? ((current.view.attempt.request?.durationMs as number | null | undefined) ??
        current.view.attempt.durationMs)
      : null;
    return {
      id: shot.id,
      code: shot.shotCode,
      title: shot.title,
      href: shotPath(data.project.slug, episode.slug, shot.id),
      pictureUrl: previewUrl(assets.get(frames.get(chosen.get(shot.id) ?? "")?.assetId ?? "")),
      clipMs: clip?.durationMs ?? null,
      lengthMs: length?.ms ?? null,
      cut: !!length?.cut,
      description: (newest?.attempt.prompt || "").trim() || fallback,
      defaultDescription: fallback,
      sound: current
        ? {
            attemptId: current.view.attempt.id,
            url: `/api/assets/${current.assetId}`,
            durationMs: durationMs ?? null,
            fits: !!length && durationMs != null && Math.abs(durationMs - length.ms) <= 100,
            fromClip: current.view.attempt.model === RUNWAY_CLIP_SOUND,
          }
        : null,
      making: views.some(inFlight),
      waiting: views.some((v) => inFlight(v) && !!v.job?.waitingForSlot),
      failed:
        newest && (newest.attempt.status === "failed" || newest.attempt.status === "cancelled")
          ? soundFailureText(newest)
          : null,
    };
  };

  return {
    scenes: scenes
      .map((scene) => ({
        id: scene.id,
        number: scene.sceneNumber,
        heading: scene.slugline,
        shots: shots.filter((s) => s.sceneId === scene.id).map(rowOf),
      }))
      .filter((s) => s.shots.length > 0),
    unavailable: can.ok ? null : can.reason,
    clipUnavailable: ((c) => (c.ok ? null : c.reason))(soundAvailability(getRegistry(), "clip")),
    atOnce: getGenerationConfig().limits.maxActivePerProject,
    activeInProject: active.length,
  };
}

/** null when the sounds cannot be read (before migration 0074, the sound column does not exist): the page says so. */
export async function episodeSoundsStateOrNull(data: ProjectData, episode: Episode) {
  try {
    return await episodeSoundsState(data, episode);
  } catch (err) {
    console.error("[episode-sounds] the sounds could not be read", { episodeId: episode.id, err });
    return null;
  }
}

/**
 * Each Shot's CURRENT sound (its newest finished one), by Shot, as an edit pins it. Empty before migration 0074 or when
 * the sounds cannot be read: an edit then simply has no sound, and nothing else is affected.
 */
export async function currentSoundsOf(data: ProjectData): Promise<Map<string, EditSound>> {
  try {
    const out = new Map<string, EditSound>();
    for (const [shotId, views] of await soundsByShot(data.project.id)) {
      const cur = currentSound(views);
      if (cur) out.set(shotId, { attemptId: cur.view.attempt.id, assetId: cur.assetId });
    }
    return out;
  } catch {
    return new Map();
  }
}

/** set_sound for every item whose Shot has a current sound the item does not have yet. */
export const soundOps = (edit: Pick<EpisodeEdit, "items">, sounds: Map<string, EditSound>): EditOp[] =>
  edit.items.flatMap((i) => {
    const s = sounds.get(i.shotId);
    return s && (i.sound?.attemptId !== s.attemptId || i.sound?.assetId !== s.assetId)
      ? [{ op: "set_sound" as const, itemId: i.id, sound: s }]
      : [];
  });
