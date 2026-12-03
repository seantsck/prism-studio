import { SILENT_MS } from "./clip-length";
import { clipOfShot } from "./sound";
import type { ProjectData, Scene } from "./schemas";

/**
 * MUSIC FOR EACH SCENE (docs/music.md): an instrumental underscore made for a scene from a mood, as long as the scene,
 * laid under it in the Episode Edit below the lines and each shot's sound. A scene is silent unless music is chosen
 * for it: its own newest music once made, or another scene's ("same music as scene N").
 */

/** ElevenLabs composes 3 s to 10 min; a scene's piece is capped at 5 min (one call within the worker's time). */
export const MUSIC_MIN_MS = 3_000;
export const MUSIC_MAX_MS = 300_000;
export const MUSIC_DESCRIPTION_MAX = 1_000;

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const sentence = (s: string) => (s && !/[.!?]$/.test(s) ? `${s}.` : s);

/**
 * What a scene's music sounds like when the creator has written nothing: from its summary (else its place and what
 * happens in its first shots, never their spoken lines) and its emotional turn.
 */
export function musicDescriptionFor(scene: Scene, data?: ProjectData): string {
  const what =
    clean(scene.summary) ||
    [clean(scene.slugline), data ? actionOf(data, scene) : ""].filter(Boolean).join(": ");
  const from = clean(scene.emotionEntering);
  const to = clean(scene.emotionLeaving);
  const parts = [`Instrumental anime underscore for this scene: ${sentence(what.slice(0, 400))}`];
  if (from && to && from.toLowerCase() !== to.toLowerCase())
    parts.push(`The mood moves from ${from} to ${to}.`);
  else if (from || to) parts.push(`Mood: ${sentence(from || to)}`);
  parts.push("Subtle and low, made to sit under dialogue. No vocals.");
  return parts.join(" ").slice(0, MUSIC_DESCRIPTION_MAX);
}

/** What happens in the scene, from its shots' first action beats in order (at most three, none a spoken line). */
function actionOf(data: ProjectData, scene: Scene): string {
  const spoken = data.dialogueLines
    .filter((l) => l.sceneId === scene.id)
    .map((l) => clean(l.originalText).toLowerCase())
    .filter(Boolean);
  const speaks = (t: string) =>
    spoken.some((line) => t.toLowerCase().includes(line) || line.includes(t.toLowerCase()));
  const beats = data.shots
    .filter((s) => s.sceneId === scene.id)
    .sort((a, b) => a.order - b.order)
    .map((s) => clean(s.action.beats[0]?.description) || clean(s.storyBeat))
    .filter((t) => t && !speaks(t));
  return [...new Set(beats)].slice(0, 3).map(sentence).join(" ");
}

/**
 * How long the scene is: each of its shots' clip length when filmed, else its set length, else 4 s; rounded up to a
 * whole second, 3 s to 5 min. `filmed`: every shot has its clip (else the length may still change).
 */
export function sceneLengthFor(
  data: ProjectData,
  sceneId: string,
): { ms: number; filmed: boolean; cut: boolean } {
  return scenesLengthFor(data, [sceneId]);
}

/** How long a run of scenes is, played one after another (as one piece of music is made for them). */
export function scenesLengthFor(
  data: ProjectData,
  sceneIds: readonly string[],
): { ms: number; filmed: boolean; cut: boolean } {
  const shots = data.shots.filter((s) => sceneIds.includes(s.sceneId));
  let total = 0;
  let filmed = shots.length > 0;
  for (const shot of shots) {
    const clip = clipOfShot(data, shot.id)?.durationMs ?? null;
    if (!clip) filmed = false;
    total += clip ?? shot.targetDurationMs ?? SILENT_MS;
  }
  const ms = Math.min(MUSIC_MAX_MS, Math.max(MUSIC_MIN_MS, Math.ceil(total / 1000) * 1000));
  return { ms, filmed, cut: total > MUSIC_MAX_MS };
}
