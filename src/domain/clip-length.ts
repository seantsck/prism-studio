import { durationSupported } from "./generation/compatibility";
import type { GenerationModel } from "./generation/schemas";
import type { DialogueLine, PerformanceTake, Shot } from "./schemas";
import { selectedTake, layoutPerformance } from "./duration";
import { spokenText } from "./voices";

/**
 * CLIPS FOR EVERY SHOT (docs/film-every-shot.md): how long each Shot's clip is.
 *
 *   1. a length set on the Shot is kept (rounded UP to a length the engine makes; longer than it makes: rule 2);
 *   2. otherwise the Shot is as long as what is said in it (the Shot's own timing rule: lead-in, each line's recorded
 *      take, the gaps between lines, the tail), rounded UP to a length the engine can make;
 *   3. a line not recorded yet is estimated from its words (said plainly: record the voices first for exact lengths);
 *   4. a Shot with no lines is SILENT_MS long; a Shot with lines is never shorter than MIN_SPOKEN_MS (a single short
 *      line, "Morning.", still needs a moment around it to read as a shot).
 *
 * A Shot's length never makes its picture out of date (timing is not a picture freshness part); it only makes clips
 * made at another length out of date.
 */
export const SILENT_MS = 4000;
export const MIN_SPOKEN_MS = 2000;
/** a line not recorded yet: about 6 Japanese characters a second, about 14 other characters a second */
const CJK_MS = 170;
const OTHER_MS = 70;
const MIN_LINE_MS = 800;

export function estimateLineMs(text: string): number {
  let ms = 0;
  for (const ch of text) {
    if (/\s/.test(ch)) continue;
    ms += /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ch) ? CJK_MS : OTHER_MS;
  }
  return Math.max(MIN_LINE_MS, Math.round(ms));
}

export interface SpokenLength {
  ms: number;
  /** "voices": every line is recorded; "estimated": at least one is not */
  source: "voices" | "estimated";
}

/** How long the Shot's lines take to say; null when it has none. */
export function spokenLength(
  shot: Pick<Shot, "audio">,
  lines: readonly Pick<DialogueLine, "id" | "originalText">[],
  takes: readonly PerformanceTake[],
): SpokenLength | null {
  const ids = shot.audio.dialogueLineIds;
  if (ids.length === 0) return null;
  let estimated = false;
  const durations = ids.map((id) => {
    const take = selectedTake(takes, id);
    if (take?.durationMs) return take.durationMs;
    estimated = true;
    const line = lines.find((l) => l.id === id);
    return line ? estimateLineMs(spokenText(line)) : MIN_LINE_MS;
  });
  const layout = layoutPerformance(shot.audio.preRollMs, shot.audio.interLineGapMs, durations);
  return { ms: layout.speechEndMs + shot.audio.postRollMs, source: estimated ? "estimated" : "voices" };
}

export type ClipLengthSource = "set" | "voices" | "estimated" | "silent";

export interface ClipLength {
  ms: number;
  source: ClipLengthSource;
  /** what is said is longer than the longest clip the engine makes (the clip is that longest length) */
  tooLong: boolean;
}

type VideoCaps = NonNullable<GenerationModel["capabilities"]["video"]>;

/** The lengths (whole and half seconds) the engine can make, shortest first. */
export function lengthsOf(v: VideoCaps): number[] {
  if (v.allowedDurationsMs?.length) return [...v.allowedDurationsMs].sort((a, b) => a - b);
  const out: number[] = [];
  for (let ms = 500; ms <= Math.min(v.maxDurationMs, 60_000); ms += 500)
    if (durationSupported(v, ms)) out.push(ms);
  return out;
}

/** The length of the Shot's clip with this engine (see the rules above); null when the engine makes no length at all. */
export function clipLengthFor(
  shot: Pick<Shot, "targetDurationMs" | "audio">,
  spoken: SpokenLength | null,
  v: VideoCaps,
): ClipLength | null {
  const lengths = lengthsOf(v);
  if (lengths.length === 0) return null;
  // a length set on the Shot (by hand, from the story, or by an earlier clip): kept, or the nearest longer length the
  // engine makes (never shorter: what the Shot was set to hold is never cut)
  if (shot.targetDurationMs != null && shot.targetDurationMs > 0) {
    const set = lengths.find((ms) => ms >= shot.targetDurationMs!);
    if (set !== undefined) return { ms: set, source: "set", tooLong: false };
  }
  const need = spoken ? Math.max(spoken.ms, MIN_SPOKEN_MS) : SILENT_MS;
  // whole seconds read best; a half second only where the engine makes no whole second that fits
  const fits = lengths.filter((ms) => ms >= need);
  const whole = fits.find((ms) => ms % 1000 === 0);
  const ms = whole ?? fits[0] ?? lengths.at(-1)!;
  return { ms, source: spoken ? spoken.source : "silent", tooLong: fits.length === 0 };
}
