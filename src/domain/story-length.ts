import { MIN_SPOKEN_MS, type SpokenLength } from "./clip-length";
import type { Shot } from "./schemas";

/**
 * SHOT LENGTHS FROM THE STORY (docs/story-lengths.md): how long a Shot needs to be for what happens in it, instead of
 * a flat SILENT_MS for every Shot without lines. Worked out from what the Shot plan already says, with no model call:
 *
 *   * a Shot with lines: its lines as recorded (or estimated), plus a moment before and after them to breathe;
 *   * a Shot without lines: the longer of what its framing needs to be read (a wide or establishing view holds
 *     longer than a close-up) and what happens in it (each action in its story beat takes about two seconds),
 *     plus a second to let a place settle when the Shot establishes it, and a second when the camera moves.
 *
 * Whole seconds, 2 to 10 (the range every engine Prism offers covers). A Shot whose story needs more than 10 s is
 * said plainly: it is better split in two than cut short.
 */
export const STORY_MIN_MS = 2000;
export const STORY_MAX_MS = 10_000;
/** about how long one action in a Shot's story beat takes on screen */
export const ACTION_MS = 2000;
/** the moment before and after a Shot's lines */
export const BREATH_MS = 500;

export interface StoryLength {
  ms: number;
  /** why, in a few plain words */
  why: string;
  /** the story asks for more than the longest clip: better split the Shot in two */
  tooMuch: boolean;
}

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/** How long the framing needs to be read on its own. */
export function framingMs(shotSize: string): { ms: number; label: string } {
  const s = shotSize.toLowerCase();
  if (/extreme wide|establishing|aerial/.test(s)) return { ms: 6000, label: "a very wide view" };
  if (/extreme close|insert|detail|macro/.test(s)) return { ms: 2500, label: "a detail" };
  if (/close/.test(s)) return { ms: 3000, label: "a close-up" };
  if (/wide|long|full/.test(s)) return { ms: 5000, label: "a wide view" };
  return { ms: 4000, label: "a medium view" };
}

/** How many separate things happen in the Shot's story beat (and its action beats), at least one. */
export function actionsIn(shot: Pick<Shot, "storyBeat" | "action">): number {
  const texts = [clean(shot.storyBeat), ...shot.action.beats.map((b) => clean(b.description))].filter(
    Boolean,
  );
  if (texts.length === 0) return 1;
  const count = (t: string) =>
    1 +
    (t.match(/;|, (?:and |then )?(?=[a-z])/g)?.length ?? 0) +
    (t.match(/(?<!, )\b(?:and|then|before|until)\b (?=[a-z]+s\b)/g)?.length ?? 0);
  // action beats name one action each; the story beat may name several
  return Math.max(count(texts[0]!), texts.length - 1 > 0 ? texts.length - 1 : 1);
}

const moving = (movement: string) => {
  const m = clean(movement).toLowerCase();
  return m !== "" && !/^(static|locked|locked[- ]off|none|still|fixed)\b/.test(m);
};

const whole = (ms: number) => Math.min(STORY_MAX_MS, Math.max(STORY_MIN_MS, Math.ceil(ms / 1000) * 1000));

/** How long the Shot should be for its story (see above). `spoken`: its lines, when it has any. */
export function storyLengthFor(
  shot: Pick<Shot, "storyBeat" | "action" | "composition" | "dramaticPurpose">,
  spoken: SpokenLength | null,
): StoryLength {
  if (spoken) {
    const need = Math.max(MIN_SPOKEN_MS, spoken.ms + 2 * BREATH_MS);
    return {
      ms: whole(need),
      why:
        spoken.source === "voices"
          ? "its lines, with a breath around them"
          : "its lines (estimated), with a breath around them",
      tooMuch: need > STORY_MAX_MS,
    };
  }
  const framing = framingMs(shot.composition.shotSize);
  const actions = actionsIn(shot);
  const action = actions * ACTION_MS;
  const establishes = /^(establish|set |introduce|open)/i.test(clean(shot.dramaticPurpose));
  const moves = moving(shot.composition.movement);
  const need = Math.max(framing.ms, action) + (establishes ? 1000 : 0) + (moves ? 1000 : 0);
  const reasons = [
    action > framing.ms ? `${actions} actions` : framing.label,
    ...(establishes ? ["sets the place"] : []),
    ...(moves ? ["the camera moves"] : []),
  ];
  return { ms: whole(need), why: reasons.join(", "), tooMuch: need > STORY_MAX_MS };
}
