import "server-only";
import { estimateLineMs, spokenLength } from "@/domain/clip-length";
import { selectedTake } from "@/domain/duration";
import { castArtStyle } from "@/domain/episode-prep";
import type { Episode, ProjectData, Shot } from "@/domain/schemas";
import { episodeShots } from "@/domain/shot-ready";
import {
  isSplitRequest,
  parseSplitPlan,
  SPLIT_OVER_MS,
  splitBatches,
  splitInstruction,
  splitRequestMinMs,
  splitRequestScene,
  type PlannedSplit,
  type SeriesLook,
  type SplitShotInput,
} from "@/domain/shot-split";
import { lengthsOf } from "@/domain/clip-length";
import { storyLengthFor } from "@/domain/story-length";
import { spokenText } from "@/domain/voices";
import { quoteShotSplit } from "./series-start";
import { shotClipEngines } from "./episode-clips";
import { filmingEngine } from "./story-lengths";
import { getWritingRepo } from "./story";

/**
 * SPLIT LONG SHOTS on the Film page (docs/shot-splits.md): the long Shots of each Scene, what asking the story writer
 * to split them costs, and the newest answers, checked against the Shots as they are NOW (a Shot whose lines changed
 * since is reported, never split from a stale answer).
 */

/** A drawn series cuts like anime, a live-action one like film coverage (the cast's art style, else the Bible). */
export function seriesLook(data: ProjectData): SeriesLook {
  const cast = castArtStyle(data) ?? "";
  if (cast && !/photo|live[- ]?action|realis|real[- ]life/i.test(cast)) return "drawn";
  const style = `${data.bible.visualStyle ?? ""}`;
  return /anime|animat|drawn|hand[- ]drawn|cartoon|illustrat|manga|cel[- ]shad/i.test(style) ? "drawn" : "live";
}

/** The shortest whole-second clip an engine makes (2 s at least): no part is shorter. */
const shortestOf = (caps: Parameters<typeof lengthsOf>[0]) =>
  Math.max(2000, lengthsOf(caps).find((ms) => ms % 1000 === 0) ?? 2000);

/** The engines a split can be planned for, each with its shortest clip; the Episode's filming engine first. */
export function splitEngines(data: ProjectData, episode: Episode) {
  const engines = shotClipEngines().filter((e) => !e.test || shotClipEngines().every((x) => x.test));
  const used = filmingEngine(data, episodeShots(data, episode.id));
  const list = engines.map((e) => ({ value: e.value, label: e.label, minMs: shortestOf(e.caps) }));
  return used ? [...list.filter((e) => e.value === used.value), ...list.filter((e) => e.value !== used.value)] : list;
}

/** The shortest part for the engine chosen (else the Episode's filming engine; 2 s when none is known). */
export function minPartMsOf(data: ProjectData, episode: Episode, engine?: string | null): number {
  const engines = splitEngines(data, episode);
  return (engines.find((e) => e.value === engine) ?? engines[0])?.minMs ?? 2000;
}

/** How long the Shot plays now: its set length, else what its lines or its story need. */
export function shotMs(data: ProjectData, shot: Shot): number {
  if (shot.targetDurationMs) return shot.targetDurationMs;
  return storyLengthFor(shot, spokenLength(shot, data.dialogueLines, data.takes)).ms;
}

const nameOf = (data: ProjectData, id: string) => data.characters.find((c) => c.id === id)?.name ?? "";

/** A Shot as the request describes it. */
export function splitInputOf(data: ProjectData, shot: Shot, sceneShots: readonly Shot[]): SplitShotInput {
  const i = sceneShots.findIndex((s) => s.id === shot.id);
  const near = (s: Shot | undefined) => (s ? `${s.shotCode}: ${s.storyBeat || s.title}` : null);
  return {
    id: shot.id,
    code: shot.shotCode,
    ms: shotMs(data, shot),
    shotSize: shot.composition.shotSize,
    beat: shot.storyBeat,
    purpose: shot.dramaticPurpose,
    people: shot.characters
      .map((c) => ({ id: c.characterId, name: nameOf(data, c.characterId) }))
      .filter((p) => p.name),
    lines: shot.audio.dialogueLineIds.flatMap((id, k) => {
      const line = data.dialogueLines.find((l) => l.id === id);
      if (!line) return [];
      return [
        {
          id,
          ref: `L${k + 1}`,
          speaker: (line.characterId && nameOf(data, line.characterId)) || line.speakerLabel || "Someone",
          characterId: line.characterId,
          text: spokenText(line),
          ms: selectedTake(data.takes, id)?.durationMs ?? estimateLineMs(spokenText(line)),
        },
      ];
    }),
    before: near(sceneShots[i - 1]),
    after: near(sceneShots[i + 1]),
  };
}

/** The Shots of a Scene that are worth splitting: longer than SPLIT_OVER_MS, not locked, not a held picture, not a part already. */
export function longShotsOf(data: ProjectData, sceneShots: readonly Shot[], minPartMs = 2000): Shot[] {
  return sceneShots.filter(
    (s) =>
      s.status !== "locked" &&
      !s.generation.noClip &&
      !s.generation.splitFrom &&
      shotMs(data, s) > Math.max(SPLIT_OVER_MS, 2 * minPartMs - 1),
  );
}

export interface SplitRequestView {
  id: string;
  status: string;
  /** the Shots it was asked about (codes) */
  codes: string[];
  error: string | null;
}

export interface SplitPartView {
  shotSize: string;
  beat: string;
  people: string[];
  lines: string[];
  ms: number;
}

export interface SplitShotView {
  shotId: string;
  code: string;
  ms: number;
  parts: SplitPartView[];
}

export interface SplitScene {
  id: string;
  number: string;
  heading: string;
  /** its long Shots now */
  long: Array<{ id: string; code: string; ms: number; beat: string; lines: number }>;
  /** what asking costs (one request per batch that fits) */
  quote: { ok: true; usd: number; paid: boolean; requests: number; label: string } | { ok: false; reason: string };
  /** the newest open requests for this Scene */
  requests: SplitRequestView[];
  /** splits ready to apply, checked against the Shots as they are now */
  ready: SplitShotView[];
  kept: string[];
  problems: Array<{ code: string; why: string }>;
}

export interface ShotSplitsState {
  look: SeriesLook;
  /** the shortest clip the filming engine makes: no part is shorter */
  minPartMs: number;
  /** the engines the cuts can be planned for (the Episode's filming engine first) */
  engines: Array<{ value: string; label: string; minMs: number }>;
  overMs: number;
  scenes: SplitScene[];
  longCount: number;
}

type Proposal = Awaited<ReturnType<Awaited<ReturnType<typeof getWritingRepo>>["listProposals"]>>[number];

/** The open (neither used nor put away) split requests of the Episode, newest first. */
export async function openSplitRequests(data: ProjectData, episode: Episode): Promise<Proposal[]> {
  const writing = await getWritingRepo();
  const out: Proposal[] = [];
  for (const session of await writing.listSessions(data.project.id, episode.id))
    for (const p of await writing.listProposals(data.project.id, session.id))
      if (isSplitRequest(p.instruction) && p.status !== "rejected" && p.status !== "accepted") out.push(p);
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The Shot codes a request asked about (from its instruction). */
const codesOf = (instruction: string) =>
  [...instruction.matchAll(/^Shot (\S+) \(/gm)].map((m) => m[1]!);

/**
 * The splits the ready requests propose, checked against the Shots NOW: each request is re-read against the current
 * description of the Shots it asked about (a Shot whose lines changed fails the check and is reported).
 */
export function plansOf(data: ProjectData, episode: Episode, requests: readonly Proposal[]) {
  const shots = episodeShots(data, episode.id);
  const bySceneShots = (sceneId: string) => shots.filter((s) => s.sceneId === sceneId);
  const splits: Array<PlannedSplit & { sceneId: string; requestId: string; minMs: number }> = [];
  const kept = new Map<string, string[]>();
  const problems = new Map<string, Array<{ code: string; why: string }>>();
  const seen = new Set<string>();
  for (const r of requests) {
    if (r.status !== "ready" || !r.result) continue;
    const sceneId = splitRequestScene(r.instruction);
    if (!sceneId) continue;
    const sceneShots = bySceneShots(sceneId);
    const inputs = codesOf(r.instruction)
      .map((code) => sceneShots.find((s) => s.shotCode === code))
      .filter((s): s is Shot => !!s && !seen.has(s.id) && !s.generation.splitFrom)
      .map((s) => splitInputOf(data, s, sceneShots));
    const plan = parseSplitPlan(r.result.ideas, inputs);
    for (const s of plan.splits) {
      seen.add(s.shotId);
      splits.push({ ...s, sceneId, requestId: r.id, minMs: splitRequestMinMs(r.instruction) });
    }
    kept.set(sceneId, [...(kept.get(sceneId) ?? []), ...plan.kept]);
    problems.set(sceneId, [...(problems.get(sceneId) ?? []), ...plan.problems]);
  }
  return { splits, kept, problems };
}

export async function shotSplitsState(data: ProjectData, episode: Episode): Promise<ShotSplitsState> {
  const look = seriesLook(data);
  const minMs = minPartMsOf(data, episode);
  const shots = episodeShots(data, episode.id);
  const requests = await openSplitRequests(data, episode);
  const { splits, kept, problems } = plansOf(data, episode, requests);
  const scenes = data.scenes
    .filter((s) => s.episodeId === episode.id)
    .sort((a, b) => a.order - b.order)
    .map((scene): SplitScene => {
      const sceneShots = shots.filter((s) => s.sceneId === scene.id);
      const long = longShotsOf(data, sceneShots, minMs);
      const inputs = long.map((s) => splitInputOf(data, s, sceneShots));
      let quote: SplitScene["quote"] = { ok: false, reason: "No long shots." };
      if (inputs.length) {
        let usd = 0;
        let paid = false;
        let label = "";
        let reason: string | null = null;
        const batches = splitBatches(scene.id, scene.sceneNumber, look, inputs, minMs);
        for (const b of batches) {
          const { text, count } = splitInstruction(scene.id, scene.sceneNumber, look, b, minMs);
          const q = quoteShotSplit(episode, scene.id, text, count, data);
          if (!q.ok) {
            reason = q.reason;
            break;
          }
          usd += q.usd;
          paid ||= q.paid;
          label = q.label;
        }
        quote = reason
          ? { ok: false, reason }
          : { ok: true, usd: Math.round(usd * 10_000) / 10_000, paid, requests: batches.length, label };
      }
      const people = (id: string) => nameOf(data, id);
      const lineText = (id: string) => {
        const l = data.dialogueLines.find((x) => x.id === id);
        return l ? `${(l.characterId && people(l.characterId)) || l.speakerLabel}: ${spokenText(l)}` : "";
      };
      return {
        id: scene.id,
        number: scene.sceneNumber,
        heading: scene.slugline,
        long: long.map((s) => ({
          id: s.id,
          code: s.shotCode,
          ms: shotMs(data, s),
          beat: s.storyBeat,
          lines: s.audio.dialogueLineIds.length,
        })),
        quote,
        requests: requests
          .filter((r) => splitRequestScene(r.instruction) === scene.id)
          .map((r) => ({
            id: r.id,
            status: r.status,
            codes: codesOf(r.instruction),
            error: r.error?.message ?? null,
          })),
        ready: splits
          .filter((s) => s.sceneId === scene.id)
          .map((s) => {
            const shot = sceneShots.find((x) => x.id === s.shotId)!;
            const lengths = partLengths(data, shot, s.parts, s.minMs);
            return {
              shotId: s.shotId,
              code: s.code,
              ms: shotMs(data, shot),
              parts: s.parts.map((p, k) => ({
                shotSize: p.shotSize,
                beat: p.beat,
                people: p.characterIds.map(people).filter(Boolean),
                lines: p.lineIds.map(lineText).filter(Boolean),
                ms: lengths[k]!,
              })),
            };
          }),
        kept: kept.get(scene.id) ?? [],
        problems: problems.get(scene.id) ?? [],
      };
    })
    .filter((s) => s.long.length || s.requests.length || s.ready.length);
  return {
    look,
    minPartMs: minMs,
    engines: splitEngines(data, episode),
    overMs: SPLIT_OVER_MS,
    scenes,
    longCount: scenes.reduce((n, s) => n + s.long.length, 0),
  };
}

/** A part's length on its own: its lines with a breath around them, else what its one moment needs (2 to 5 s). */
export function partMs(data: ProjectData, shot: Shot, lineIds: string[], beat: string, shotSize: string): number {
  const part: Shot = {
    ...shot,
    storyBeat: beat,
    action: { ...shot.action, beats: [] },
    composition: { ...shot.composition, shotSize },
    audio: { ...shot.audio, dialogueLineIds: lineIds },
    dramaticPurpose: "",
  };
  const ms = storyLengthFor(part, spokenLength(part, data.dialogueLines, data.takes)).ms;
  return lineIds.length ? ms : Math.min(ms, SPLIT_OVER_MS);
}


/**
 * Every part's length, so the parts together run about as long as the Shot did: a part with lines keeps what its
 * lines need; the silent parts share the time left (each 2 to 5 s, whole seconds). The parts run longer than the Shot
 * only when its lines need it, or when each silent part is at its shortest.
 */
export function partLengths(
  data: ProjectData,
  shot: Shot,
  parts: ReadonlyArray<{ lineIds: string[]; beat: string; shotSize: string }>,
  minMs = 2000,
): number[] {
  const own = parts.map((p) => Math.max(minMs, partMs(data, shot, p.lineIds, p.beat, p.shotSize)));
  const silent = parts.map((p, i) => (p.lineIds.length ? -1 : i)).filter((i) => i >= 0);
  if (silent.length === 0) return own;
  const spoken = own.reduce((t, ms, i) => (parts[i]!.lineIds.length ? t + ms : t), 0);
  const wanted = own.reduce((t, ms, i) => (parts[i]!.lineIds.length ? t : t + ms), 0);
  const left = shotMs(data, shot) - spoken;
  if (left >= wanted) return own;
  const scale = Math.max(0, left) / wanted;
  return own.map((ms, i) =>
    parts[i]!.lineIds.length
      ? ms
      : Math.max(minMs, Math.min(Math.max(minMs, SPLIT_OVER_MS), Math.floor((ms * scale) / 1000) * 1000)),
  );
}

export async function shotSplitsStateOrNull(data: ProjectData, episode: Episode) {
  try {
    return await shotSplitsState(data, episode);
  } catch (err) {
    console.error("[shot-splits] could not be worked out", { episodeId: episode.id, err });
    return null;
  }
}
