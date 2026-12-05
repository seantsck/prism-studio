/**
 * THE MIX (docs/render-mix.md): how an episode's sounds are balanced in the final render. Pure and deterministic, so a
 * piece's sound is the same wherever it is rendered and its cache key says exactly what it contains.
 *
 *   dialogue first   the recorded lines (and a clip's own sound) play at full level, untouched
 *   ducking          while anyone speaks, the music, the backgrounds and the effects step down, and come back up after.
 *                    The dips are worked out from the plan (we know exactly when every line plays), never by listening
 *                    to the mix, so a dip runs smoothly across piece boundaries: every piece sees the same lines.
 *   loudness         the finished episode is measured and set to one standard level (EBU R128 loudnorm, two passes),
 *                    so no episode or scene is much louder than another (see FfmpegEpisodeRenderer.assemble)
 */

/** Bump when the mix's sound changes: every piece's sound key changes with it (its picture key does not). */
export const MIX_VERSION = "mix-1";

/** How far each kind steps down under speech (a gain: 0.3 ≈ −10 dB). */
export const DUCK_DEPTH = { music: 0.3, background: 0.5, sound: 0.7 } as const;
export type DuckedKind = keyof typeof DUCK_DEPTH;
/** The dip starts a little before a line and recovers slowly after it. */
export const DUCK_ATTACK_MS = 200;
export const DUCK_RELEASE_MS = 600;
/** Lines closer than this are one stretch of speech: the music does not bob up between them. */
export const DUCK_MERGE_GAP_MS = 800;

/** The finished episode's loudness (streaming standard), its peak ceiling and loudness range. */
export const LOUDNESS = { integratedLufs: -16, truePeakDb: -1.5, rangeLu: 11 } as const;

export interface Interval {
  startMs: number;
  endMs: number;
}

/** Speech on the timeline: lines merged where they are close together. */
export function speechStretches(lines: readonly Interval[]): Interval[] {
  const sorted = lines.filter((l) => l.endMs > l.startMs).sort((a, b) => a.startMs - b.startMs);
  const out: Interval[] = [];
  for (const l of sorted) {
    const last = out[out.length - 1];
    if (last && l.startMs - last.endMs <= DUCK_MERGE_GAP_MS) last.endMs = Math.max(last.endMs, l.endMs);
    else out.push({ ...l });
  }
  return out;
}

/** One dip, in ms from the start of a sound fragment: down from `a` to `b`, held to `c`, back up by `d`. */
export type DuckRamp = [number, number, number, number];

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * The dips a sound fragment playing over [fromMs, toMs) of the timeline needs, relative to the fragment's start. Only
 * the stretches whose dip reaches into the fragment are kept.
 */
export function duckRamps(fromMs: number, toMs: number, stretches: readonly Interval[]): DuckRamp[] {
  const out: DuckRamp[] = [];
  for (const s of stretches) {
    const a = s.startMs - DUCK_ATTACK_MS;
    const d = s.endMs + DUCK_RELEASE_MS;
    if (d <= fromMs || a >= toMs) continue;
    out.push([r3(a - fromMs), r3(s.startMs - fromMs), r3(s.endMs - fromMs), r3(d - fromMs)]);
  }
  return out;
}

const sec = (ms: number) => r3(ms / 1000);

/**
 * The gain of a ducked fragment over its own time `t` (seconds), as an ffmpeg expression for `volume=...:eval=frame`:
 * 1 where nobody speaks, `depth` under speech, linear ramps between. Overlapping dips take the deepest.
 */
export function duckExpression(ramps: readonly DuckRamp[], depth: number): string | null {
  if (!ramps.length) return null;
  const one = ([a, b, c, d]: DuckRamp) => {
    const rise = `(t-${sec(a)})/${sec(Math.max(1, b - a))}`;
    const fall = `(${sec(d)}-t)/${sec(Math.max(1, d - c))}`;
    return `max(0,min(1,min(${rise},${fall})))`;
  };
  const amount = ramps.map(one).reduce((acc, x) => `max(${acc},${x})`);
  return `1-${r3(1 - depth)}*${amount}`;
}

/** The value of `duckExpression` at time `tMs` (for tests and the preview player). */
export function duckGainAt(ramps: readonly DuckRamp[], depth: number, tMs: number): number {
  let amount = 0;
  for (const [a, b, c, d] of ramps) {
    const rise = (tMs - a) / Math.max(1, b - a);
    const fall = (d - tMs) / Math.max(1, d - c);
    amount = Math.max(amount, Math.max(0, Math.min(1, rise, fall)));
  }
  return 1 - (1 - depth) * amount;
}

/** The loudnorm measurement pass prints a JSON block; null when it is not there. */
export function parseLoudnormJson(stderr: string): {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
} | null {
  const m = stderr.match(/\{[^{}]*"input_i"[^{}]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]) as Record<string, string>;
    const keys = ["input_i", "input_tp", "input_lra", "input_thresh", "target_offset"] as const;
    if (keys.some((k) => !Number.isFinite(Number(j[k])))) return null;
    return {
      input_i: j.input_i!,
      input_tp: j.input_tp!,
      input_lra: j.input_lra!,
      input_thresh: j.input_thresh!,
      target_offset: j.target_offset!,
    };
  } catch {
    return null;
  }
}

export const loudnormTarget = () =>
  `loudnorm=I=${LOUDNESS.integratedLufs}:TP=${LOUDNESS.truePeakDb}:LRA=${LOUDNESS.rangeLu}`;
