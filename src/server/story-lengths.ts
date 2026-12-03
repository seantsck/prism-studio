import "server-only";
import { clipLengthFor, lengthsOf, spokenLength } from "@/domain/clip-length";
import type { GenerationRequest } from "@/domain/generation/schemas";
import { isAnimationAttempt } from "@/domain/generation/schemas";
import type { Episode, ProjectData, Shot } from "@/domain/schemas";
import { episodeShots } from "@/domain/shot-ready";
import { storyLengthFor } from "@/domain/story-length";
import { shotClipEngines } from "./episode-clips";
import { getRegistry } from "./generation";

/**
 * SHOT LENGTHS FROM THE STORY (docs/story-lengths.md), on the Film page: each Shot's length now (what its clip would
 * be: set, from its lines, or the plain silent length) beside the length its story asks for, the running time and
 * the filming price both ways, and the Shots the story would want split. Nothing changes until the creator uses
 * them; a Shot already filmed is shown, never changed by "Use the story's lengths".
 */
export interface StoryLengthShot {
  id: string;
  code: string;
  /** what happens, from its story beat */
  beat: string;
  hasLines: boolean;
  /** it has a clip already */
  filmed: boolean;
  /** its clip length now, with the engine */
  nowMs: number;
  /** its clip length with no length set (its lines, else the plain silent length) */
  autoMs: number;
  /** a length is set on the Shot (by hand, from the story, or by its clip) */
  setMs: number | null;
  /** what the story asks for */
  storyMs: number;
  why: string;
  tooMuch: boolean;
  /** its set length is shorter than its lines (a line would be cut) */
  cutsLines: boolean;
}

export interface StoryLengthsState {
  engine: { value: string; label: string } | null;
  /** the lengths a Shot can be set to with this engine (whole seconds where it makes them) */
  choices: number[];
  scenes: Array<{ id: string; number: string; heading: string; shots: StoryLengthShot[] }>;
  /** the whole episode, every Shot at its length now / at the story's lengths (filmed Shots as filmed) */
  runtimeNowMs: number;
  runtimeStoryMs: number;
  /** the Shots not filmed yet, in film seconds and at the engine's price (null: it cannot be priced here) */
  toFilm: { count: number; nowMs: number; storyMs: number; nowUsd: number | null; storyUsd: number | null };
  /** Shots whose length would change with "Use the story's lengths" */
  changes: number;
}

/** The engine's own price for one clip of `ms` (null when it cannot be worked out here). */
function priceOf(value: string, ms: number): number | null {
  try {
    const registry = getRegistry();
    const [provider, ...rest] = value.split("/");
    const model = registry.model(provider!, rest.join("/"));
    const adapter = registry.adapter(provider!);
    if (!model || !adapter) return null;
    if (!registry.billsMoney(model)) return 0;
    const est = adapter.estimateCost(
      {
        schemaVersion: 1,
        modality: "image_to_video",
        provider: model.provider,
        modelId: model.modelId,
        prompt: { positive: "", negative: "" },
        durationMs: ms,
        resolution: null,
        aspectRatio: "16:9",
        fps: null,
        seed: null,
        references: [],
        startFrameAssetId: null,
        endFrameAssetId: null,
        audioAssetIds: [],
        providerOptions: {},
        idempotencyKey: "price-only",
      } as unknown as GenerationRequest,
      model,
    );
    return typeof est.amount === "number" && Number.isFinite(est.amount) ? est.amount : null;
  } catch {
    return null;
  }
}

/** The engine the Episode was filmed with (newest), else the first paid one offered, else the first. */
export function filmingEngine(data: ProjectData, shots: Shot[]) {
  const engines = shotClipEngines();
  const used = data.attempts
    .filter((a) => isAnimationAttempt(a) && shots.some((s) => s.id === a.shotId) && a.status === "succeeded")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((a) => `${a.provider}/${a.model}`)
    .find((v) => engines.some((e) => e.value === v));
  const value = used ?? engines.find((e) => e.paid && !e.test)?.value ?? engines[0]?.value;
  return engines.find((e) => e.value === value) ?? null;
}

export const isFilmed = (data: ProjectData, shotId: string) =>
  data.attempts.some((a) => a.shotId === shotId && a.approved && isAnimationAttempt(a));

/** Each Shot's story length (with this engine: rounded up to a length it makes). */
export function storyLengthOf(
  data: ProjectData,
  shot: Shot,
  caps: Parameters<typeof clipLengthFor>[2],
): { ms: number; why: string; tooMuch: boolean } {
  const spoken = spokenLength(shot, data.dialogueLines, data.takes);
  const story = storyLengthFor(shot, spoken);
  const fits = clipLengthFor({ targetDurationMs: story.ms, audio: shot.audio }, spoken, caps);
  return { ms: fits?.ms ?? story.ms, why: story.why, tooMuch: story.tooMuch || !!fits?.tooLong };
}

export function storyLengthsState(data: ProjectData, episode: Episode): StoryLengthsState {
  const shots = episodeShots(data, episode.id);
  const engine = filmingEngine(data, shots);
  const scenes = data.scenes.filter((s) => s.episodeId === episode.id).sort((a, b) => a.order - b.order);
  const empty = { count: 0, nowMs: 0, storyMs: 0, nowUsd: 0, storyUsd: 0 };
  if (!engine)
    return {
      engine: null,
      choices: [],
      scenes: [],
      runtimeNowMs: 0,
      runtimeStoryMs: 0,
      toFilm: empty,
      changes: 0,
    };
  const rows = new Map<string, StoryLengthShot>();
  for (const shot of shots) {
    const spoken = spokenLength(shot, data.dialogueLines, data.takes);
    const now = clipLengthFor(shot, spoken, engine.caps);
    const story = storyLengthOf(data, shot, engine.caps);
    const auto = clipLengthFor({ ...shot, targetDurationMs: null }, spoken, engine.caps);
    const filmed = isFilmed(data, shot.id);
    rows.set(shot.id, {
      id: shot.id,
      code: shot.shotCode,
      beat: shot.storyBeat.trim(),
      hasLines: shot.audio.dialogueLineIds.length > 0,
      filmed,
      nowMs: now?.ms ?? 0,
      autoMs: auto?.ms ?? 0,
      setMs: shot.targetDurationMs ?? null,
      storyMs: story.ms,
      why: story.why,
      tooMuch: story.tooMuch,
      cutsLines: !!spoken && shot.targetDurationMs != null && (now?.ms ?? 0) < spoken.ms,
    });
  }
  const all = [...rows.values()];
  const open = all.filter((r) => !r.filmed);
  const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
  const price = (msList: number[]) => {
    let total = 0;
    for (const ms of msList) {
      const p = priceOf(engine.value, ms);
      if (p === null) return null;
      total += p;
    }
    return Math.round(total * 10_000) / 10_000;
  };
  const made = lengthsOf(engine.caps);
  const wholes = made.filter((ms) => ms % 1000 === 0);
  const lengths = wholes.length ? wholes : made;
  return {
    engine: { value: engine.value, label: engine.label },
    choices: lengths,
    scenes: scenes
      .map((s) => ({
        id: s.id,
        number: s.sceneNumber,
        heading: s.slugline,
        shots: shots.filter((x) => x.sceneId === s.id).map((x) => rows.get(x.id)!),
      }))
      .filter((s) => s.shots.length > 0),
    runtimeNowMs: sum(all.map((r) => r.nowMs)),
    runtimeStoryMs: sum(all.map((r) => (r.filmed ? r.nowMs : r.storyMs))),
    toFilm: {
      count: open.length,
      nowMs: sum(open.map((r) => r.nowMs)),
      storyMs: sum(open.map((r) => r.storyMs)),
      nowUsd: price(open.map((r) => r.nowMs)),
      storyUsd: price(open.map((r) => r.storyMs)),
    },
    changes: open.filter((r) => r.setMs !== r.storyMs).length,
  };
}

export function storyLengthsStateOrNull(data: ProjectData, episode: Episode) {
  try {
    return storyLengthsState(data, episode);
  } catch (err) {
    console.error("[story-lengths] could not be worked out", { episodeId: episode.id, err });
    return null;
  }
}
