import { LIMITS } from "./story/writing";
import type { Shot } from "./schemas";

/**
 * SPLIT LONG SHOTS (docs/shot-splits.md). A video engine improvises everything after a clip's first frame, so a long
 * clip drifts: faces, outfits and the room wander further the longer it runs. A long Shot is better as a few short
 * Shots, each with its own picture. Prism's story writer proposes the parts of each long Shot of a Scene (what each
 * shows, how close the camera is, who is in it, which lines it carries); this file builds that request, reads the
 * answer and CHECKS it (every line lands in exactly one part, whole and in order, so the voices already recorded are
 * reused), and turns an accepted plan into Shots. Nothing changes until the creator ticks the Shots and applies.
 *
 * Applying: the original Shot becomes part 1 (same id: its pictures and clips stay as its history, out of date because
 * what it shows changed); parts 2.. are new Shots right after it, coded `<code>-2`, `<code>-3`. Every part keeps the
 * original's place, lighting, time, looks, props and constraints: a part changes only what happens and the framing.
 */

/** Shots longer than this are offered for splitting. */
export const SPLIT_OVER_MS = 5000;
export const MAX_PARTS = 4;

/** The look the cuts follow: a drawn series cuts like anime, a live-action one like film coverage. */
export type SeriesLook = "drawn" | "live";

export interface SplitLine {
  id: string;
  /** how the request names it: L1, L2… in the Shot's order */
  ref: string;
  speaker: string;
  /** the Character speaking, when a principal speaks */
  characterId: string | null;
  text: string;
  ms: number;
}

export interface SplitShotInput {
  id: string;
  code: string;
  ms: number;
  shotSize: string;
  beat: string;
  purpose: string;
  people: Array<{ id: string; name: string }>;
  lines: SplitLine[];
  /** the Shot before and after it in the Scene, for continuity ("13A: Sean drives…") */
  before: string | null;
  after: string | null;
}

const MARK = (sceneId: string) => `[split ${sceneId}]`;

/** A writing request that suggests the splits of a Scene (of this Scene, when given). */
export const isSplitRequest = (instruction: string, sceneId?: string) =>
  /^Split the long shots /.test(instruction) && (sceneId == null || instruction.includes(MARK(sceneId)));

/** The shortest part a split request was planned for (the filming engine's shortest clip it named). */
export const splitRequestMinMs = (instruction: string) => {
  const s = /no clip shorter than ([\d.]+) s/.exec(instruction)?.[1];
  return s ? Math.round(Number(s) * 1000) : 2000;
};

/** The Scene a split request is for. */
export const splitRequestScene = (instruction: string) => /\[split ([^\]\s]+)\]/.exec(instruction)?.[1] ?? null;

const one = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const secs = (ms: number) => `${Math.round(ms / 100) / 10} s`;

const LOOK_RULES: Record<SeriesLook, string> = {
  drawn:
    "This is a drawn anime series: cut like anime. Short shots (2 to 5 seconds each), a new angle on each beat, reaction close-ups, a detail insert (the ball, a hand, a face) where it sharpens the moment.",
  live: "This is a live-action series: cut like film coverage. A wide or master view to place people, then over-the-shoulder shots and singles of whoever speaks or reacts. A moment meant to play long (a held look, a slow walk) may stay whole.",
};

/**
 * The request: one idea per long Shot, in order, titled "Shot <code>". The Scene itself is sent with it (the request's
 * scope), so each Shot is listed with what it shows now, who is in it and its lines with their lengths.
 */
export function splitInstruction(
  sceneId: string,
  sceneNumber: string,
  look: SeriesLook,
  shots: readonly SplitShotInput[],
  minPartMs = 2000,
): { text: string; count: number } {
  const head = [
    `Split the long shots of scene ${sceneNumber} ${MARK(sceneId)}. Give exactly ${shots.length} ideas, one per shot below, in the same order, titled "Shot <code>".`,
    "A video engine animates each shot from one picture and drifts the longer the clip runs, so split each long shot into 2 to 4 shorter shots that together tell the same moment, in order, leading from the shot before to the shot after.",
    LOOK_RULES[look],
    "Each part keeps the shot's place, lighting and outfits; only what happens and the framing change. Only people listed for the shot can appear. Frame whoever speaks a line in the part that carries it.",
    "Lines are recorded already: each line goes in exactly one part, whole, in order (a part may carry several lines or none). Keep each part's lines under about 5 seconds when the lines allow.",
    `The video engine makes no clip shorter than ${secs(minPartMs)}: no part may be shorter, so a shot only ${secs(2 * minPartMs)} long or less splits in two at most, and a shot that cannot be split well is kept whole.`,
    "Each idea's detail is either exactly the line",
    "Keep whole",
    "or one line per part:",
    "Part <n> | <framing: wide, medium, close-up, over-the-shoulder, insert…> | People: <names, or none> | Lines: <L refs, or none> | Shows: <what happens, one sentence>",
    "",
  ].join("\n");
  const block = (s: SplitShotInput, short: boolean) =>
    [
      `Shot ${s.code} (${secs(s.ms)}, ${s.shotSize || "framing not set"}): ${one(s.beat || s.purpose, short ? 160 : 320)}`,
      `  People: ${s.people.map((p) => p.name).join(", ") || "none"}`,
      ...(s.lines.length
        ? s.lines.map(
            (l) => `  ${l.ref} ${l.speaker} (${secs(l.ms)}): ${one(l.text, short ? 60 : 140)}`,
          )
        : ["  Lines: none"]),
      ...(!short && s.before ? [`  Before: ${one(s.before, 100)}`] : []),
      ...(!short && s.after ? [`  After: ${one(s.after, 100)}`] : []),
    ].join("\n");
  for (const short of [false, true]) {
    const text = head + shots.map((s) => block(s, short)).join("\n");
    if (text.length <= LIMITS.instruction) return { text, count: shots.length };
  }
  return { text: "", count: 0 };
}

/** The most Shots one request can carry: the longest prefix whose request fits. */
export function splitBatches(
  sceneId: string,
  sceneNumber: string,
  look: SeriesLook,
  shots: readonly SplitShotInput[],
  minPartMs = 2000,
): SplitShotInput[][] {
  const out: SplitShotInput[][] = [];
  let rest = [...shots];
  while (rest.length) {
    let n = rest.length;
    while (n > 1 && !splitInstruction(sceneId, sceneNumber, look, rest.slice(0, n), minPartMs).text) n--;
    out.push(rest.slice(0, n));
    rest = rest.slice(n);
  }
  return out;
}

export interface PlannedPart {
  beat: string;
  shotSize: string;
  characterIds: string[];
  lineIds: string[];
}

export interface PlannedSplit {
  shotId: string;
  code: string;
  parts: PlannedPart[];
}

export interface SplitPlan {
  splits: PlannedSplit[];
  /** Shots the writer said to keep whole */
  kept: string[];
  /** Shots whose answer did not hold together (left as they are), with why */
  problems: Array<{ code: string; why: string }>;
}

const clean = (s: string) =>
  s
    .replace(/\*\*|`/g, "")
    .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "")
    .replace(/\s+/g, " ")
    .trim();

const field = (parts: string[], name: string) => {
  const p = parts.find((x) => new RegExp(`^${name}\\s*:`, "i").test(x));
  return p === undefined ? null : p.replace(new RegExp(`^${name}\\s*:\\s*`, "i"), "").trim();
};

const nobody = (s: string) => /^(none|nobody|no one|-|—)?$/i.test(s.trim());

/** A name as the writer wrote it → one of the Shot's people (full name, or a first or last name that is unique). */
function personOf(name: string, people: SplitShotInput["people"]): string | null {
  const n = name.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").trim();
  if (!n) return null;
  const exact = people.find((p) => p.name.toLowerCase() === n);
  if (exact) return exact.id;
  const partial = people.filter((p) =>
    p.name
      .toLowerCase()
      .split(/[\s()]+/)
      .some((w) => w && w === n.split(" ")[0]),
  );
  return partial.length === 1 ? partial[0]!.id : null;
}

/** One Shot's answer as its parts, or why it does not hold together. */
export function parseShotSplit(
  detail: string,
  shot: SplitShotInput,
): { kind: "split"; parts: PlannedPart[] } | { kind: "keep" } | { kind: "problem"; why: string } {
  const rows = detail
    .split("\n")
    .map(clean)
    .filter(Boolean);
  if (rows.length === 0) return { kind: "problem", why: "no answer" };
  if (rows.every((r) => !/^part\b/i.test(r)) && rows.some((r) => /^keep\b/i.test(r))) return { kind: "keep" };
  const parts: PlannedPart[] = [];
  for (const row of rows.filter((r) => /^part\b/i.test(r))) {
    const cells = row.split("|").map((c) => c.trim());
    const framing = one(cells[1] ?? "", 40);
    const people = field(cells, "people") ?? "";
    const lines = field(cells, "lines") ?? "";
    const shows = one(field(cells, "shows") ?? cells.slice(4).join(" "), 600);
    if (!shows) return { kind: "problem", why: "a part does not say what it shows" };
    const lineIds: string[] = [];
    if (!nobody(lines))
      for (const ref of lines.match(/L\d+/gi) ?? []) {
        const line = shot.lines.find((l) => l.ref.toLowerCase() === ref.toLowerCase());
        if (!line) return { kind: "problem", why: `it names a line that is not in the shot (${ref})` };
        lineIds.push(line.id);
      }
    const characterIds = nobody(people)
      ? []
      : [
          ...new Set(
            people
              .split(/,|\band\b|&/)
              .map((n) => personOf(n, shot.people))
              .filter((id): id is string => !!id),
          ),
        ];
    // whoever speaks a line is in the part that carries it (when they are one of the Shot's people)
    for (const id of lineIds) {
      const speaker = shot.lines.find((l) => l.id === id)?.characterId;
      if (speaker && shot.people.some((p) => p.id === speaker) && !characterIds.includes(speaker))
        characterIds.push(speaker);
    }
    parts.push({ beat: shows, shotSize: framing || shot.shotSize, characterIds, lineIds });
  }
  if (parts.length < 2) return { kind: "problem", why: "fewer than two parts" };
  if (parts.length > MAX_PARTS) return { kind: "problem", why: `more than ${MAX_PARTS} parts` };
  const order = parts.flatMap((p) => p.lineIds);
  const want = shot.lines.map((l) => l.id);
  if (order.length !== want.length || order.some((id, i) => id !== want[i]))
    return {
      kind: "problem",
      why: "its lines are not each in one part, whole and in order",
    };
  return { kind: "split", parts };
}

/** The writer's answer for a batch of Shots, checked Shot by Shot. */
export function parseSplitPlan(
  ideas: ReadonlyArray<{ title: string; detail: string }>,
  shots: readonly SplitShotInput[],
): SplitPlan {
  const plan: SplitPlan = { splits: [], kept: [], problems: [] };
  for (const shot of shots) {
    const idea = ideas.find(
      (i) => clean(i.title).replace(/^shot\s*/i, "").toLowerCase() === shot.code.toLowerCase(),
    );
    if (!idea) {
      plan.problems.push({ code: shot.code, why: "the answer said nothing about it" });
      continue;
    }
    const r = parseShotSplit(idea.detail, shot);
    if (r.kind === "keep") plan.kept.push(shot.code);
    else if (r.kind === "problem") plan.problems.push({ code: shot.code, why: r.why });
    else plan.splits.push({ shotId: shot.id, code: shot.code, parts: r.parts });
  }
  return plan;
}

/** A part's code: part 1 keeps the Shot's code, the others are `<code>-<n>` (never one the Scene already has). */
export function partCode(code: string, n: number, taken: ReadonlySet<string>): string {
  if (n === 1) return code;
  let c = `${code}-${n}`;
  for (let k = 2; taken.has(c); k++) c = `${code}-${n}${String.fromCharCode(96 + k)}`;
  return c;
}

/**
 * The Shots an accepted split leaves in the Scene: the original as part 1, the new parts after it, and every later
 * Shot moved down to make room (only Shots that change are returned). `lengthOf` gives each part its length (its
 * lines, else what its story needs), `newId` the new parts' ids.
 */
export function applySplit(
  shot: Shot,
  split: PlannedSplit,
  sceneShots: readonly Shot[],
  opts: { newId: () => string; now: string; lengthOf: (part: Shot) => number | null },
): Shot[] {
  const n = split.parts.length;
  const taken = new Set(sceneShots.map((s) => s.shotCode));
  const ids = split.parts.map((_, i) => (i === 0 ? shot.id : opts.newId()));
  const parts = split.parts.map((p, i): Shot => {
    const sizeChanged = p.shotSize.toLowerCase() !== shot.composition.shotSize.toLowerCase();
    const characters = shot.characters.filter((c) => p.characterIds.includes(c.characterId));
    const base: Shot = {
      ...shot,
      id: ids[i]!,
      shotCode: partCode(shot.shotCode, i + 1, taken),
      title: `${shot.title} (${i + 1}/${n})`,
      storyBeat: p.beat,
      order: shot.order + i,
      status: "draft",
      targetDurationMs: null,
      composition: {
        ...shot.composition,
        shotSize: p.shotSize,
        framing: sizeChanged ? "" : shot.composition.framing,
      },
      characters,
      continuity: {
        ...shot.continuity,
        previousShotId: i === 0 ? shot.continuity.previousShotId : ids[i - 1]!,
        characterCount: shot.continuity.characterCount === null ? null : characters.length,
      },
      action: {
        beats: [],
        beginningPose: i === 0 ? shot.action.beginningPose : "",
        endingPose: i === n - 1 ? shot.action.endingPose : "",
      },
      audio: { ...shot.audio, dialogueLineIds: p.lineIds },
      generation: {
        ...shot.generation,
        startFrameAssetId: i === 0 ? shot.generation.startFrameAssetId : null,
        endFrameAssetId: null,
        referenceVideoAssetId: i === 0 ? shot.generation.referenceVideoAssetId : null,
        noClip: false,
        splitFrom: { shotId: shot.id, part: i + 1, of: n },
      },
      scriptSources: { ...shot.scriptSources, dialogueLineIds: p.lineIds },
      approval: { storyboardApproved: false, performanceApproved: false, continuityApproved: false },
      createdAt: i === 0 ? shot.createdAt : opts.now,
      updatedAt: opts.now,
    };
    return { ...base, targetDurationMs: opts.lengthOf(base) };
  });
  const later = sceneShots
    .filter((s) => s.id !== shot.id && s.order > shot.order)
    .map((s) => ({
      ...s,
      order: s.order + n - 1,
      continuity:
        s.continuity.previousShotId === shot.id
          ? { ...s.continuity, previousShotId: ids[n - 1]! }
          : s.continuity,
      updatedAt: opts.now,
    }));
  return [...parts, ...later];
}
