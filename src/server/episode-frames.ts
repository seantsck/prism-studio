import "server-only";
import { ProductionFrameError } from "@/data/production-frame-repository";
import { buildShotContext } from "@/domain/context";
import { generatedFramePromotion } from "@/domain/generated-production-frame";
import { planSetSpend } from "@/domain/generation/candidates";
import type { OutcomeRecord } from "@/domain/generation/performance";
import { isProductionFrameAttempt, type GenerationJob } from "@/domain/generation/schemas";
import { hasStoredImage } from "@/domain/generation/subject-image";
import { selectedProductionFrameFreshness } from "@/domain/production-frame";
import type { Asset, Episode, GenerationAttempt, ProjectData, Shot } from "@/domain/schemas";
import {
  misplacedPeople,
  planStandInSwap,
  standInAdvice,
  undressedPeople,
  type StandInAdvice,
  type StandInSwap,
} from "@/domain/shot-stand-in";
import {
  blockerText,
  DEFAULT_OUTDOOR_WEATHER,
  episodeShots,
  framedShotIds,
  MAX_WEATHER,
  pictureGate,
  planEpisodeReady,
  readyPlanScenes,
  withReadyPlan,
  type EpisodeReadyPlan,
} from "@/domain/shot-ready";
import { planCandidateSet } from "@/generation/candidate-set";
import { shotPath } from "@/lib/paths";
import { previewUrl } from "@/lib/utils";
import { getCandidateRepo } from "./candidates";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";
import { locationSetEngines } from "./location-set";
import { getMediaQaRepo } from "./media-qa";
import { GeneratedFrameRefused, promoteGeneratedFrame } from "./production-frame-generated";
import { getProductionFrameRepo } from "./production-frames";
import { SUGGESTED_VIEWS_MODEL } from "./reference-views";
import { getRepo } from "./repo";

/**
 * PICTURES FOR EVERY SHOT of an Episode (each Shot's Production Frame), made in bulk from the Shots page:
 *
 *   1. the details a picture needs are filled in for every Shot, free (src/domain/shot-ready.ts);
 *   2. one picture per Shot is made through the SAME path as the Shot page's "Generate Production Frame" (a one-model
 *      candidate set: same gate, same price, same worker), all for one total price and one confirmation;
 *   3. a finished picture becomes its Shot's picture when the Shot has none and there is nothing to choose between.
 *
 * This module is the read side: where every Shot stands, what the details step would do, and what each picture costs.
 */

/**
 * The mark of a picture made by this step: the purpose of its one-picture candidate set (the one free text a set
 * carries). Only such a picture is ever put to use on its own; one the creator made on the Shot stays theirs to choose.
 */
export const EPISODE_PICTURES_PURPOSE = "Made with the pictures of every shot of the episode.";
/** The mark of a picture asked for again from the Shots page (docs/redo-pictures.md): it replaces the Shot's picture. */
export const EPISODE_REDO_PURPOSE = "Redone from the pictures of every shot of the episode.";

/** A picture being made now. */
export interface FrameMaking {
  status: string;
  startedAt: string | null;
  createdAt: string;
  engine: string;
  retrying: string | null;
  /** on the server's waiting list: the worker starts it when a slot frees up (docs/film-waiting-list.md) */
  waiting: boolean;
}

export interface EpisodeFrameShot {
  id: string;
  code: string;
  title: string;
  href: string;
  /** its picture: the chosen Production Frame */
  picture: { url: string | null } | null;
  /** the chosen picture no longer matches the Shot (the Shot changed since it was made) */
  outdated: boolean;
  making: FrameMaking | null;
  /** the newest try failed (and it has no picture): why, in the engine's or the site's words */
  failed: string | null;
  /** that try (null: none failed), so a failure seen again is told from a new one */
  failedTry: string | null;
  /**
   * …it gave up because the engine kept turning the request away (too many in a short time). Nothing was charged and
   * nothing is wrong with the Shot: it only has to be made again, a little later.
   */
  refused: boolean;
  /** finished pictures that did not become the Shot's picture on their own, and why */
  unused: string | null;
  /** those are for the creator to settle on the Shot (choose one, fit it): no new picture is drawn here meanwhile */
  settle: boolean;
  /** the details step has something to fill in for it, or to lock for it */
  needsDetails: boolean;
  /** what stops a picture even once the details are filled in */
  blockers: string[];
}

export interface EpisodeFrameScene {
  id: string;
  number: string;
  heading: string;
  outdoors: boolean;
  shots: EpisodeFrameShot[];
}

/**
 * The Shots an engine would draw without any picture of their place. The place has pictures, but the engine takes none
 * of a place, or it takes only so many reference pictures and the essential ones of the people in the Shot (each one's
 * main picture and outfit) fill it: the place's main picture is kept ahead of everything else (`productionFrameOverflow`).
 * The place is then drawn from its description alone. Making the pictures here accepts that for every Shot, so it is
 * said before anything is made.
 */
export interface PlaceLeftOut {
  /** the most reference pictures the engine takes (null: not known) */
  limit: number | null;
  /** false: the engine takes no pictures of places at all */
  takesPlaces: boolean;
  shotIds: string[];
}

/** Someone who could be put in a person's Shots instead, with what that would do. */
export interface CastChoice {
  id: string;
  name: string;
  /** the one Look they would wear in every one of the Shots (null: it differs from Scene to Scene) */
  wears: string | null;
  /** putting them there also locks that Look (it is what the pictures are drawn from) */
  locks: boolean;
  /** of the Shots, the ones they are in already: there the person simply leaves */
  already: number;
}

/**
 * Someone in the Shots who has no outfit (Look), and what one press can do about it (src/domain/shot-stand-in.ts): put
 * someone who has their Looks in those Shots instead, or take the person out. Only the Shots that can be changed are
 * counted: not a locked one, one that has its picture, or one whose picture is being made.
 */
export interface OutfitFix {
  characterId: string;
  name: string;
  shots: Array<{ id: string; code: string }>;
  /** of those, the Shots this person is alone in: taking them out leaves a frame with nobody in it */
  alone: number;
  /** this person's lines in those Shots: who is drawn changes, who speaks does not */
  lines: number;
  /** who could be there instead, the likeliest first, each with the outfit they would wear */
  choices: CastChoice[];
  /** the one the name and the story both point at, and why in a sentence (null: the creator chooses) */
  suggested: { id: string; why: string } | null;
}

/**
 * A part in a Scene's Shots that looks to be on the wrong side (`misplacedPeople`): "Teammate", described as one
 * lead's, in a Scene of the other lead. The Shots can be drawn as they are, so this is something to check, with the
 * same one press as an `OutfitFix` (for this Scene's Shots only).
 */
export interface CastCheck extends OutfitFix {
  /** this part in this Scene: what "it is right" is remembered by */
  key: string;
  scene: { id: string; number: string; heading: string };
  /** why it is shown, in a sentence */
  reason: string;
  /** what the part wears in those Shots now */
  wearsNow: string[];
}

export interface EpisodeFramesState {
  scenes: EpisodeFrameScene[];
  /** what "fill in the details" would do; `sceneIds` is empty when there is nothing left to fill in */
  details: {
    sceneIds: string[];
    counts: EpisodeReadyPlan["counts"];
    looks: string[];
    locations: string[];
    /** the weather offered for the outdoor Scenes, and how long what is typed instead may be */
    weather: string;
    maxWeather: number;
  };
  engines: Array<{ value: string; label: string; paid: boolean; test: boolean }>;
  suggested: string;
  /** each drawable Shot's cost with each engine (dollars; null: it cannot be made with it, see `problems`) */
  prices: Record<string, Record<string, number | null>>;
  problems: Record<string, Record<string, string>>;
  /** by engine: the drawable Shots it would draw without any picture of their place (see `PlaceLeftOut`) */
  placeLeftOut: Record<string, PlaceLeftOut>;
  /** the people with no outfit among the Shots that cannot be drawn, each with what one press can do about it */
  outfitFixes: OutfitFix[];
  /** the parts that look to be on the wrong side, Scene by Scene: to check before their pictures are made */
  castChecks: CastCheck[];
  atOnce: number;
  activeInProject: number;
  /** pictures of the project the engine is turning away right now, each waiting to try again (the worker starts nothing more of it meanwhile: generation-postgres releaseWaiting) */
  refusing: number;
}

/** What is said of a picture the engine kept turning away. */
export const REFUSED_PICTURE =
  "the engine kept turning it away (too many requests in a short time). Nothing was charged.";

/** What a picture's tile says while the engine is turning it away and it waits to try again. */
export const RETRYING_REFUSED = "The engine is turning requests away for a moment. It tries again by itself.";

/** A job the engine is turning away for now: it failed for that reason and waits to try again. */
const isRefusal = (job: Pick<GenerationJob, "lastErrorCategory"> | null | undefined) =>
  job?.lastErrorCategory === "rate_limit";

const newestFirst = (a: GenerationAttempt, b: GenerationAttempt) => b.attemptNumber - a.attemptNumber;

/** The tries at a Shot's picture, newest first. */
export const pictureTries = (data: Pick<ProjectData, "attempts">, shotId: string): GenerationAttempt[] =>
  data.attempts.filter((a) => a.shotId === shotId && isProductionFrameAttempt(a)).sort(newestFirst);

const inFlight = (a: GenerationAttempt, jobs: ReadonlyMap<string, GenerationJob>) =>
  jobs.has(a.id) || a.status === "queued" || a.status === "running";

/**
 * A Shot's finished pictures that could become its picture now (made from the Shot as it stands, in the Shot's shape),
 * and why the others could not. Pure: read from the attempts' own frozen records.
 */
export function finishedPictures(
  data: ProjectData,
  shotId: string,
  assets: ReadonlyMap<string, Asset>,
): { usable: GenerationAttempt[]; refused: { why: string; settle: boolean } | null } {
  const done = pictureTries(data, shotId).filter(
    (a) =>
      a.status === "succeeded" &&
      a.reviewStatus !== "rejected" &&
      hasStoredImage(assets.get(a.outputAssetId ?? "")),
  );
  if (done.length === 0) return { usable: [], refused: null };
  const ctx = buildShotContext(data, shotId);
  const usable: GenerationAttempt[] = [];
  let refused: { why: string; settle: boolean } | null = null;
  for (const a of done) {
    const verdict = generatedFramePromotion(ctx, {
      attempt: a,
      original: assets.get(a.outputAssetId!)!,
      delivery: null,
    });
    if (verdict.available) usable.push(a);
    else
      refused ??=
        verdict.code === "stale"
          ? { why: "Its last picture was made before the shot changed, so it is not used.", settle: false }
          : verdict.code === "needs_conform"
            ? // the same engine would draw the same shape again: fitting it is done on the Shot
              { why: "Its picture is not in the shot's shape yet: open the shot to fit it.", settle: true }
            : { why: verdict.reason, settle: false };
  }
  return { usable, refused };
}

/**
 * A finished picture made by this step becomes its Shot's picture when the Shot has none, none is being made, and it is
 * the only one that could (with several, the choice is the creator's, on the Shot; so is a picture the creator made on
 * the Shot themselves). A picture already chosen is never replaced. Returns the project with the new pictures in place.
 *
 * It runs when a page that shows the pictures is read (the Shots page, Next step), and those pages are the way
 * to every Shot: whatever goes wrong here is logged and the project is returned as it was read, so the page still
 * opens and the pictures simply wait on their Shots to be used.
 */
export async function autoUseShotPictures(data: ProjectData, episodeId: string): Promise<ProjectData> {
  try {
    return await putFinishedPicturesToUse(data, episodeId);
  } catch (err) {
    console.error("[episode-frames] finished pictures could not be put to use", { episodeId, err });
    return data;
  }
}

async function putFinishedPicturesToUse(data: ProjectData, episodeId: string): Promise<ProjectData> {
  const framed = framedShotIds(data);
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const todo: Array<{ shotId: string; attemptId: string }> = [];
  for (const shot of data.shots) {
    if (shot.episodeId !== episodeId || framed.has(shot.id)) continue;
    const tries = pictureTries(data, shot.id);
    if (tries.length === 0 || tries.some((a) => a.status === "queued" || a.status === "running")) continue;
    const { usable } = finishedPictures(data, shot.id, assets);
    if (usable.length === 1) todo.push({ shotId: shot.id, attemptId: usable[0]!.id });
  }
  // a redo (docs/redo-pictures.md): its newest picture, finished, replaces the Shot's picture unless the creator chose
  // a picture after asking for it; the picture it replaces stays one of the Shot's pictures (a version)
  const selections = new Map((data.productionFrameSelections ?? []).map((x) => [x.shotId, x]));
  const frameById = new Map((data.productionFrames ?? []).map((f) => [f.id, f]));
  const redo: Array<{ shotId: string; attemptId: string; askedAt: string }> = [];
  for (const shot of data.shots) {
    if (shot.episodeId !== episodeId || !framed.has(shot.id)) continue;
    const tries = pictureTries(data, shot.id);
    const newest = tries[0];
    if (
      !newest ||
      newest.status !== "succeeded" ||
      tries.some((a) => a.status === "queued" || a.status === "running")
    )
      continue;
    const chosen = selections.get(shot.id);
    if (!chosen || frameById.get(chosen.productionFrameId)?.sourceGenerationAttemptId === newest.id) continue;
    if (chosen.selectedAt >= newest.createdAt) continue;
    if (finishedPictures(data, shot.id, assets).usable[0]?.id !== newest.id) continue;
    redo.push({ shotId: shot.id, attemptId: newest.id, askedAt: newest.createdAt });
  }
  if (todo.length === 0 && redo.length === 0) return data;
  const frames = await getProductionFrameRepo();
  const sets = await getCandidateRepo({ startInlineWorker: false });
  // read again just before writing: a picture chosen meanwhile (another tab) is never replaced
  const current = (await frames.listForProject(data.project.id)).selections;
  const taken = new Set(current.map((s) => s.shotId));
  const chosenAt = new Map(current.map((x) => [x.shotId, x.selectedAt]));
  const deps = {
    frames,
    generation: await getGenerationRepo({ startInlineWorker: false }),
    qa: await getMediaQaRepo({ startInlineWorker: false }),
  };
  const userId = (await getRepo()).currentUserId();
  let used = 0;
  for (const t of todo) {
    if (taken.has(t.shotId)) continue;
    try {
      const made = await sets.findSetForAttempt(t.attemptId);
      if (made?.set.purpose !== EPISODE_PICTURES_PURPOSE) continue;
      await promoteGeneratedFrame(deps, buildShotContext(data, t.shotId), { attemptId: t.attemptId, userId });
      used++;
    } catch (err) {
      // refused (the Shot changed this second, say): it stays a picture to choose on the Shot. Anything else must not
      // take the page down with it: the picture is simply not used yet.
      if (!(err instanceof GeneratedFrameRefused) && !(err instanceof ProductionFrameError))
        console.error("[episode-frames] a finished picture could not be used", { shotId: t.shotId, err });
    }
  }
  for (const t of redo) {
    // read again just before writing: a picture chosen meanwhile (after the redo was asked for) is never replaced
    if ((chosenAt.get(t.shotId) ?? "") >= t.askedAt) continue;
    try {
      const made = await sets.findSetForAttempt(t.attemptId);
      if (made?.set.purpose !== EPISODE_REDO_PURPOSE) continue;
      await promoteGeneratedFrame(deps, buildShotContext(data, t.shotId), { attemptId: t.attemptId, userId });
      used++;
    } catch (err) {
      if (!(err instanceof GeneratedFrameRefused) && !(err instanceof ProductionFrameError))
        console.error("[episode-frames] a redone picture could not be used", { shotId: t.shotId, err });
    }
  }
  if (used === 0) return data;
  const after = await frames.listForProject(data.project.id);
  return { ...data, productionFrames: after.frames, productionFrameSelections: after.selections };
}

/** The engines a Shot's picture can be made with (the same as a Location's: pictures from words and references). */
export const shotPictureEngines = locationSetEngines;

/**
 * Each Shot's cost with each engine, from the SAME plan a submission is checked against (`planCandidateSet`): one plan
 * per Shot prices every engine. Dollars of cost; null where it cannot be made, with the reason. The same plan says
 * which reference pictures the engine is sent: a Shot whose place has pictures, none of them sent, is reported too.
 */
export function quoteShotPictures(
  data: ProjectData,
  shotIds: readonly string[],
  engines: ReadonlyArray<{ value: string }>,
  outcomes: readonly OutcomeRecord[],
) {
  const registry = getRegistry();
  const config = getGenerationConfig();
  const prices: Record<string, Record<string, number | null>> = {};
  const problems: Record<string, Record<string, string>> = {};
  const placeLeftOut: Record<string, PlaceLeftOut> = {};
  const selections = engines.map((e) => {
    const at = e.value.indexOf("/");
    return { provider: e.value.slice(0, at), modelId: e.value.slice(at + 1) };
  });
  engines.forEach((e, i) => {
    prices[e.value] = {};
    problems[e.value] = {};
    const refs = registry.model(selections[i]!.provider, selections[i]!.modelId)?.capabilities.references;
    placeLeftOut[e.value] = {
      limit: refs?.maxReferences ?? null,
      takesPlaces: !!refs?.referenceImages && !!refs.locationReferences,
      shotIds: [],
    };
  });
  if (engines.length === 0) return { prices, problems, placeLeftOut };
  for (const id of shotIds) {
    let items: ReturnType<typeof planCandidateSet>["items"];
    try {
      items = planCandidateSet({
        data,
        shotId: id,
        registry,
        config,
        selections,
        outcomes,
        purpose: "production_frame",
      }).items;
    } catch {
      for (const e of engines) {
        prices[e.value]![id] = null;
        problems[e.value]![id] = "This picture cannot be priced right now.";
      }
      continue;
    }
    items.forEach((it, i) => {
      const e = engines[i]!.value;
      // exactly the spend check a one-picture set gets
      const spend = planSetSpend({
        candidates: [
          { billsMoney: it.billsMoney, estimateUsd: it.estimateUsd, displayName: it.fit.displayName },
        ],
        paidEnabled: config.paid.enabled,
        maxSetUsd: config.candidateSet.maxUsd,
        maxPerGenerationUsd: config.paid.maxUsd,
        maxCandidates: config.candidateSet.maxCandidates,
      });
      const why = it.blockers[0] ?? spend.blockers[0]?.message ?? null;
      if (why || spend.totalUsd == null) {
        prices[e]![id] = null;
        problems[e]![id] = why ?? "The price of this picture is not known.";
      } else prices[e]![id] = it.billsMoney ? spend.totalUsd : 0;
      const place = (it.evaluation.compatibility?.inputs ?? []).filter(
        (x) => x.kind === "reference" && (x.role === "location" || x.role === "location_view"),
      );
      if (place.length > 0 && !place.some((x) => x.used)) placeLeftOut[e]!.shotIds.push(id);
    });
  }
  return { prices, problems, placeLeftOut };
}

/** Where a picture of this Shot stands, apart from what the details step and the gate say. */
function pictureOf(
  data: ProjectData,
  shot: Shot,
  assets: ReadonlyMap<string, Asset>,
  jobs: ReadonlyMap<string, GenerationJob>,
  framed: ReadonlySet<string>,
) {
  const tries = pictureTries(data, shot.id);
  const active = tries.find((a) => inFlight(a, jobs));
  const job = active ? jobs.get(active.id) : undefined;
  const making: FrameMaking | null = active
    ? {
        status: job?.status ?? active.status,
        startedAt: job?.startedAt ?? job?.submittedAt ?? null,
        createdAt: active.createdAt,
        engine: `${active.provider}/${active.model}`,
        waiting: !!job?.waitingForSlot,
        retrying:
          job?.status === "queued" && job.lastErrorMessage
            ? isRefusal(job)
              ? RETRYING_REFUSED
              : job.lastErrorMessage
            : null,
      }
    : null;
  if (framed.has(shot.id)) {
    const ctx = buildShotContext(data, shot.id);
    const frame = ctx.selectedProductionFrame;
    return {
      picture: { url: previewUrl(assets.get(frame?.assetId ?? "")) },
      outdated: selectedProductionFrameFreshness(ctx).status === "stale",
      making,
      newestFailed: null as GenerationAttempt | null,
      unused: null as string | null,
      settle: false,
    };
  }
  const { usable, refused } = making
    ? { usable: [], refused: null }
    : finishedPictures(data, shot.id, assets);
  const newest = tries[0];
  return {
    picture: null,
    outdated: false,
    making,
    newestFailed:
      !making &&
      usable.length === 0 &&
      newest &&
      (newest.status === "failed" || newest.status === "cancelled")
        ? newest
        : null,
    unused:
      usable.length > 1
        ? `${usable.length} pictures are ready: open the shot and choose one.`
        : usable.length === 1
          ? "A picture is ready: open the shot to use it."
          : (refused?.why ?? null),
    settle: usable.length > 0 || refused?.settle === true,
  };
}

/** A person's Shots, who could be there instead and what each choice would do: what a row of the page shows. */
function fixOf(
  person: { characterId: string; name: string; shots: Shot[] },
  advice: StandInAdvice,
  plan: (replacementId: string | null) => StandInSwap,
): OutfitFix {
  const out = plan(null);
  const choices = advice.choices.flatMap((c) => {
    const p = plan(c.characterId);
    return p.ok
      ? [{ id: c.characterId, name: c.name, wears: p.wears, locks: p.looks.length > 0, already: p.already }]
      : [];
  });
  const suggested = advice.suggested;
  return {
    characterId: person.characterId,
    name: person.name,
    shots: person.shots.map((s) => ({ id: s.id, code: s.shotCode })),
    alone: person.shots.filter((s) => s.characters.length === 1).length,
    lines: out.ok ? out.lines : 0,
    choices,
    suggested:
      suggested && choices.some((c) => c.id === suggested.characterId)
        ? { id: suggested.characterId, why: suggested.why }
        : null,
  };
}

/**
 * The people with no outfit in the Episode's Shots still to be drawn, each with who could be there instead and what
 * that would change. Every choice is planned with the SAME plan the action writes (`planStandInSwap`), so what the
 * page says a press does is what it does. `making`: the Shots whose picture is being made (left as they are).
 */
export function outfitFixesOf(
  data: ProjectData,
  after: ProjectData,
  episodeId: string,
  making: ReadonlySet<string>,
): OutfitFix[] {
  const opts = { after, skip: making };
  return undressedPeople(data, episodeId, opts)
    .filter((p) => p.shots.length > 0)
    .map((p) =>
      fixOf(p, standInAdvice(data, episodeId, p), (to) =>
        planStandInSwap(data, episodeId, p.characterId, to, opts),
      ),
    );
}

/**
 * The parts that look to be on the wrong side, Scene by Scene, each with who could be there instead (nobody of the
 * side that is not in the Scene is suggested) and what that would change, planned for that Scene's Shots only.
 */
export function castChecksOf(
  data: ProjectData,
  after: ProjectData,
  episodeId: string,
  making: ReadonlySet<string>,
): CastCheck[] {
  const opts = { after, skip: making };
  return misplacedPeople(data, episodeId, opts)
    .filter((m) => m.shots.length > 0)
    .map((m) => {
      const shotIds = new Set(m.shots.map((s) => s.id));
      return {
        ...fixOf(m, standInAdvice(data, episodeId, m, { notWith: m.lead.id }), (to) =>
          planStandInSwap(data, episodeId, m.characterId, to, { ...opts, shotIds }),
        ),
        key: `${m.characterId}:${m.scene.id}`,
        scene: { id: m.scene.id, number: m.scene.sceneNumber, heading: m.scene.slugline },
        reason: m.reason,
        wearsNow: m.wears,
      };
    });
}

/** How many failed tries are asked for their reason on one page (each is one small read). */
const FAILURE_REASONS = 20;

/**
 * Where every Shot of the Episode stands (`episodeFramesState`), for a page that must open whatever happens here: null
 * when it cannot be worked out (logged), so the page says the step could not be shown and the rest of it is as usual.
 */
export async function episodeFramesStateOrNull(
  data: ProjectData,
  episode: Episode,
): Promise<EpisodeFramesState | null> {
  try {
    return await episodeFramesState(data, episode);
  } catch (err) {
    console.error("[episode-frames] the pictures step could not be worked out", {
      episodeId: episode.id,
      err,
    });
    return null;
  }
}

export async function episodeFramesState(data: ProjectData, episode: Episode): Promise<EpisodeFramesState> {
  const generation = await getGenerationRepo({ startInlineWorker: false });
  // the waiting list too: a picture waiting for a slot on the server is shown as such
  const all = await generation.listActiveProjectJobs(data.project.id, { withWaiting: true });
  const active = all.filter((j) => !j.waitingForSlot);
  const jobs = new Map(all.map((j) => [j.attemptId, j]));
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const framed = framedShotIds(data);
  const plan = planEpisodeReady(data, episode.id);
  const after = withReadyPlan(data, plan);
  const changed = new Set(plan.shots.map((s) => s.id));
  const lockLooks = new Set(plan.looks.map((l) => l.id));
  const lockLocations = new Set(plan.locations.map((l) => l.id));
  const shots = episodeShots(data, episode.id);

  const failures: Array<{ shotId: string; attemptId: string; at: string }> = [];
  const rows = new Map<string, EpisodeFrameShot>();
  const drawable: string[] = [];
  for (const shot of shots) {
    const p = pictureOf(data, shot, assets, jobs, framed);
    const open = !p.picture && !p.making;
    const needsDetails =
      !framed.has(shot.id) &&
      (changed.has(shot.id) ||
        shot.characters.some((c) => c.lookId && lockLooks.has(c.lookId)) ||
        (!!shot.spatial.locationId && lockLocations.has(shot.spatial.locationId)));
    const blockers = open ? pictureGate(after, shot.id).map(blockerText) : [];
    if (p.newestFailed)
      failures.push({ shotId: shot.id, attemptId: p.newestFailed.id, at: p.newestFailed.createdAt });
    // priced once it can be drawn now: its details are filled in, and no picture of it waits on the Shot to be chosen
    // (or fitted), which is settled there and not by drawing it again here
    if (open && blockers.length === 0 && !needsDetails && !p.settle) drawable.push(shot.id);
    rows.set(shot.id, {
      id: shot.id,
      code: shot.shotCode,
      title: shot.title,
      href: shotPath(data.project.slug, episode.slug, shot.id),
      picture: p.picture,
      outdated: p.outdated,
      making: p.making,
      failed: p.newestFailed ? "The last try did not finish." : null,
      failedTry: p.newestFailed?.id ?? null,
      refused: false,
      unused: p.unused,
      settle: p.settle,
      needsDetails,
      blockers,
    });
  }
  // why the newest try failed, in the engine's own words (a few at a time, the newest failures first: those are the
  // ones a run of pictures in progress has to know about)
  failures.sort((a, b) => b.at.localeCompare(a.at));
  await Promise.all(
    failures.slice(0, FAILURE_REASONS).map(async (f) => {
      const view = await generation.getAttemptView(f.attemptId).catch(() => null);
      const row = rows.get(f.shotId)!;
      if (isRefusal(view?.job)) {
        row.refused = true;
        row.failed = REFUSED_PICTURE;
        return;
      }
      const why = view?.job?.lastErrorMessage?.trim();
      if (why) row.failed = why;
    }),
  );

  const makingNow = new Set(shots.filter((s) => rows.get(s.id)!.making).map((s) => s.id));
  const engines = shotPictureEngines();
  const outcomes = drawable.length
    ? await (await getCandidateRepo({ startInlineWorker: false })).listOutcomeRecords(data.project.id)
    : [];
  const { prices, problems, placeLeftOut } = quoteShotPictures(data, drawable, engines, outcomes);
  const scenes = data.scenes
    .filter((s) => s.episodeId === episode.id)
    .sort((a, b) => a.order - b.order)
    .map((s) => ({
      id: s.id,
      number: s.sceneNumber,
      heading: s.slugline,
      outdoors: s.intExt !== "INT",
      shots: shots.filter((x) => x.sceneId === s.id).map((x) => rows.get(x.id)!),
    }))
    .filter((s) => s.shots.length > 0);
  return {
    scenes,
    details: {
      sceneIds: readyPlanScenes(data, plan, episode.id),
      counts: plan.counts,
      looks: plan.looks.map((l) => l.name),
      locations: plan.locations.map((l) => l.name),
      weather: DEFAULT_OUTDOOR_WEATHER,
      maxWeather: MAX_WEATHER,
    },
    engines,
    suggested: SUGGESTED_VIEWS_MODEL,
    prices,
    problems,
    placeLeftOut,
    outfitFixes: outfitFixesOf(data, after, episode.id, makingNow),
    castChecks: castChecksOf(data, after, episode.id, makingNow),
    atOnce: getGenerationConfig().limits.maxActivePerProject,
    activeInProject: active.length,
    refusing: active.filter((j) => j.status === "queued" && isRefusal(j)).length,
  };
}
