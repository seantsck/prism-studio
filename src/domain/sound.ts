import { isAnimationAttempt } from "./generation/schemas";
import type { ProjectData, Scene, Shot } from "./schemas";

/**
 * SOUND (docs/sound.md), in two layers so nothing jumps at a cut:
 *   * a SCENE's BACKGROUND: its room tone, crowd or weather, made once as a smoothly looping sound and laid under the
 *     whole scene in the Episode Edit, repeating when the scene is longer than the piece;
 *   * each SHOT's EFFECTS: what happens in the shot (footsteps, a ball, a door), exactly as long as its clip, with no
 *     background of its own.
 * Voices and music are never in either: the lines are the recorded takes, and music is the episode's own.
 */

/** ElevenLabs makes 0.5 to 30 seconds of sound per request. */
export const SOUND_MIN_MS = 500;
export const SOUND_MAX_MS = 30_000;
export const SOUND_DESCRIPTION_MAX = 1_000;

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const sentence = (s: string) => (s && !/[.!?]$/.test(s) ? `${s}.` : s);

/**
 * What a Shot's EFFECTS are when the creator has written nothing else: its own effects notes when it has them, else the
 * sounds of its action; never its background (the scene's background runs under every shot) and never speech or music.
 */
export function soundDescriptionFor(data: ProjectData, shot: Shot): string {
  const foley = clean(shot.audio.foley);
  const parts: string[] = [];
  if (foley) parts.push(sentence(foley));
  else {
    // never a spoken line: a beat or story beat that repeats one of the shot's own lines is left out (words in a sound
    // prompt invite speech, and the line is the recorded take)
    const spoken = data.dialogueLines
      .filter((l) => shot.audio.dialogueLineIds.includes(l.id) || l.sceneId === shot.sceneId)
      .map((l) => clean(l.originalText).toLowerCase())
      .filter((t) => t.length > 0);
    const speaks = (t: string) => {
      const low = t.toLowerCase();
      return spoken.some((line) => low.includes(line) || line.includes(low));
    };
    const action = [clean(shot.action.beats[0]?.description), clean(shot.storyBeat)].find(
      (t) => t && !speaks(t),
    );
    parts.push(
      action
        ? `Sounds of the action: ${sentence(action.slice(0, 300))}`
        : "Small natural sounds of movement.",
    );
  }
  parts.push("Only these sounds: no background ambience, no speech, no voices, no music.");
  return parts.join(" ").slice(0, SOUND_DESCRIPTION_MAX);
}

/**
 * What a scene's BACKGROUND is when the creator has written nothing else: the ambience notes of its shots (in order,
 * each once, at most three), else the sound of its place at that time of day; steady, looping, and never speech or
 * music.
 */
export function backgroundDescriptionFor(data: ProjectData, scene: Scene): string {
  const notes = data.shots
    .filter((s) => s.sceneId === scene.id)
    .sort((a, b) => a.order - b.order)
    .map((s) => clean(s.audio.ambience))
    .filter(Boolean);
  const location = data.locations.find((l) => l.id === scene.locationId) ?? null;
  const place = clean(location?.name) || clean(scene.slugline);
  const time = clean(scene.timeOfDay).toLowerCase();
  const parts: string[] = [];
  const own = [...new Set(notes)].slice(0, 3).map(sentence).join(" ");
  if (own) parts.push(own);
  else parts.push(`Natural background sound of ${place || "the place"}${time ? `, ${time}` : ""}.`);
  parts.push(
    "A steady, continuous background that loops smoothly. No speech, no voices, no music, no sudden sounds.",
  );
  return parts.join(" ").slice(0, SOUND_DESCRIPTION_MAX);
}

/** The Shot's clip (its approved animation), if it has one, and how long it is. */
export function clipOfShot(
  data: ProjectData,
  shotId: string,
): { attemptId: string; durationMs: number | null } | null {
  const clip = data.attempts
    .filter((a) => a.shotId === shotId && a.approved && isAnimationAttempt(a))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  return clip ? { attemptId: clip.id, durationMs: clip.durationMs } : null;
}

/**
 * How long the Shot's sound is: exactly its clip's length (ElevenLabs takes tenths of a second), within what one
 * request makes. null: the Shot has no clip yet, or its length is not known; its sound waits for it.
 */
export function soundLengthFor(clipMs: number | null): { ms: number; cut: boolean } | null {
  if (!clipMs || clipMs <= 0) return null;
  const ms = Math.min(SOUND_MAX_MS, Math.max(SOUND_MIN_MS, Math.round(clipMs / 100) * 100));
  return { ms, cut: clipMs > SOUND_MAX_MS };
}

/**
 * How long a scene's background piece is: the scene's length, at most what one request makes (30 s); a longer scene
 * repeats the piece, which is made to loop without a seam.
 */
export function backgroundLengthFor(sceneMs: number): number {
  return Math.min(SOUND_MAX_MS, Math.max(SOUND_MIN_MS * 6, Math.round(sceneMs / 100) * 100));
}
