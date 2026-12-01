import "server-only";
import type { ProjectData, Scene } from "@/domain/schemas";
import {
  planningOutputTokens,
  sceneSnapshot,
  type SceneSnapshot,
  type ShotPlan,
  type ShotPlanScope,
} from "@/domain/story/shot-list";
import { estimateWritingInputTokens } from "@/domain/story/writing";
import { estimateUsd, type StoryModel } from "@/story/provider";
import { SHOT_PLANNER_INSTRUCTIONS, shotPlannerInput } from "@/story/shot-planner-prompt";
import { resolveWriter, WRITING_AI_OFF } from "./series-start";
import { getStoryRegistry } from "./story";

/**
 * What planning one Scene's Shots sends and what it can cost at most: the same numbers whether the Scene is planned
 * on its own page or with the rest of its Episode, so the price shown is the price checked when it is queued.
 */
export interface ShotPlanEstimate {
  snap: SceneSnapshot;
  inputTokens: number;
  maxOutputTokens: number;
  usd: number;
}

/** null when the Scene's heading is not in the Episode's screenplay (it cannot be planned). */
export function shotPlanEstimate(
  data: ProjectData,
  scene: Scene,
  model: StoryModel,
  scope: ShotPlanScope = { kind: "full" },
  basePlan: ShotPlan | null = null,
): ShotPlanEstimate | null {
  const episode = data.episodes.find((e) => e.id === scene.episodeId);
  const snap = episode ? sceneSnapshot(data, episode, scene) : null;
  if (!snap) return null;
  const inputTokens = estimateWritingInputTokens(
    SHOT_PLANNER_INSTRUCTIONS,
    shotPlannerInput({ context: snap.context, sceneText: snap.sceneText, scope, basePlan }),
  );
  const maxOutputTokens = planningOutputTokens(snap.context, model.maxOutputTokens || 32_000);
  return { snap, inputTokens, maxOutputTokens, usd: estimateUsd(model, inputTokens, maxOutputTokens) };
}

/** `sceneFingerprint`: the Scene's current screenplay (null when its heading is not in the Episode's script). */
export type ScenePlanQuote = (
  { ok: true; model: string; label: string; paid: boolean; usd: number } | { ok: false; reason: string }
) & { sceneFingerprint: string | null };

/** The price of planning one Scene with the writer the steps recommend (or the one named). */
export function quoteScenePlan(data: ProjectData, scene: Scene, writer?: string | null): ScenePlanQuote {
  const r = resolveWriter(writer);
  if (!r) {
    const episode = data.episodes.find((e) => e.id === scene.episodeId);
    const snap = episode ? sceneSnapshot(data, episode, scene) : null;
    return { ok: false, reason: WRITING_AI_OFF, sceneFingerprint: snap?.sceneFingerprint ?? null };
  }
  const e = shotPlanEstimate(data, scene, r.model);
  if (!e)
    return {
      ok: false,
      reason: "Its heading is not in the episode's script. Check it on the Script page.",
      sceneFingerprint: null,
    };
  const sceneFingerprint = e.snap.sceneFingerprint;
  if (e.inputTokens + e.maxOutputTokens > r.model.contextTokens)
    return { ok: false, reason: "This scene is too long to plan in one request.", sceneFingerprint };
  const max = getStoryRegistry().spend.maxUsd;
  if (r.model.paid && e.usd > max)
    return {
      ok: false,
      reason: `Planning it would cost up to $${e.usd.toFixed(4)}, over this server's limit of $${max.toFixed(2)} per request.`,
      sceneFingerprint,
    };
  return {
    ok: true,
    model: r.writer.value,
    label: r.writer.label,
    paid: r.model.paid,
    usd: e.usd,
    sceneFingerprint,
  };
}
