import { isAnimationAttempt } from "./generation/schemas";
import type { ProjectData, Shot } from "./schemas";

/**
 * SOUND FOR EVERY SHOT (docs/sound.md): a Shot's ambience and effects, made from its written sound notes, exactly as
 * long as its clip, and laid under it in the Episode Edit below the recorded lines. Voices and music are never in it:
 * the lines are the recorded takes, and music is the episode's own.
 */

/** ElevenLabs makes 0.5 to 30 seconds of sound per request. */
export const SOUND_MIN_MS = 500;
export const SOUND_MAX_MS = 30_000;
export const SOUND_DESCRIPTION_MAX = 1_000;

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const sentence = (s: string) => (s && !/[.!?]$/.test(s) ? `${s}.` : s);

/**
 * What a Shot sounds like when the creator has written nothing else: its own ambience and effects notes when it has
 * them, else the sound of its place at that time of day and of its action; always without speech or music (the
 * recorded lines and the episode's music are laid separately).
 */
export function soundDescriptionFor(data: ProjectData, shot: Shot): string {
  const ambience = clean(shot.audio.ambience);
  const foley = clean(shot.audio.foley);
  const scene = data.scenes.find((s) => s.id === shot.sceneId) ?? null;
  const location = data.locations.find((l) => l.id === scene?.locationId) ?? null;
  const place = clean(location?.name) || clean(scene?.slugline);
  const time = clean(scene?.timeOfDay).toLowerCase();
  const parts: string[] = [];
  if (ambience) parts.push(sentence(ambience));
  else if (place) parts.push(`Natural ambient sound of ${place}${time ? `, ${time}` : ""}.`);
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
    if (action) parts.push(`Sounds of the action: ${sentence(action.slice(0, 300))}`);
  }
  parts.push("No speech, no voices, no music.");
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
