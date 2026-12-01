import "server-only";
import type { ShotListProposal } from "@/data/shot-list-repository";
import {
  characterWardrobe,
  sceneShotStatus,
  sceneWardrobe,
  type EpisodeShotScene,
  type EpisodeShotsState,
  type ScenePlanState,
  type SceneWardrobe,
} from "@/domain/episode-shots";
import type { Episode, ProjectData, Scene } from "@/domain/schemas";
import { label } from "@/domain/story/shot-list";
import {
  effectiveShot,
  isIncluded,
  reviewOfShotList,
  type ShotListReview,
} from "@/domain/story/shot-list-review";
import { quoteScenePlan } from "./shot-plan-quote";
import { getShotListRepo } from "./story";

/**
 * The Shots step of one Episode, as its panel reads it: every Scene with how many Shots it has, what its newest shot
 * list is doing, what planning it costs, and who wears what in it. It reads only; nothing is queued or created here.
 */
export async function episodeShotsState(data: ProjectData, episode: Episode): Promise<EpisodeShotsState> {
  const scenes = data.scenes.filter((s) => s.episodeId === episode.id).sort((a, b) => a.order - b.order);
  const all = scenes.length
    ? await (await getShotListRepo()).listForEpisode(data.project.id, episode.id)
    : [];
  let writer: EpisodeShotsState["writer"] = null;
  const rows = scenes.map((scene): EpisodeShotScene => {
    const versions = all.filter((p) => p.sceneId === scene.id);
    const record = versions[0] ?? null;
    const parent = record?.parentId ? (versions.find((v) => v.id === record.parentId) ?? null) : null;
    const q = quoteScenePlan(data, scene);
    const review = record ? reviewOfShotList(record, parent) : null;
    const plan: ScenePlanState | null = record
      ? {
          id: record.id,
          status: record.status,
          // what Create would make: the creator's review when there is one, else everything Prism proposed
          shots: review ? review.items.filter(isIncluded).length : (record.plan?.shots.length ?? 0),
          current: q.sceneFingerprint === record.sceneFingerprint,
        }
      : null;
    if (q.ok) writer ??= { model: q.model, label: q.label, paid: q.paid };
    const shots = data.shots.filter((s) => s.sceneId === scene.id).length;
    const status = sceneShotStatus(shots, plan);
    return {
      sceneId: scene.id,
      number: scene.sceneNumber,
      heading: scene.slugline,
      href: `/projects/${data.project.slug}/episodes/${episode.slug}/scenes/${scene.id}/plan`,
      placed: data.locations.some((l) => l.id === scene.locationId && !l.trashedAt),
      lines: data.dialogueLines.filter((l) => l.sceneId === scene.id).length,
      shots,
      status,
      running: record?.status === "running",
      plan: plan
        ? {
            id: plan.id,
            shots: plan.shots,
            href: `/projects/${data.project.slug}/episodes/${episode.slug}/scenes/${scene.id}/plan?proposal=${plan.id}`,
            list: status === "planned" && record && review ? plannedShots(record, review) : [],
          }
        : null,
      costUsd: q.ok ? (q.paid ? q.usd : 0) : null,
      reason: q.ok ? null : q.reason,
      failure: status === "failed" ? (record?.error?.message.slice(0, 200) ?? null) : null,
      // once there is a plan to create, the people ITS shots put in frame (a scene nobody speaks in has people too)
      wardrobe:
        status === "planned" && record && review
          ? plannedWardrobe(data, scene, record, review)
          : sceneWardrobe(data, scene),
    };
  });
  return { scenes: rows, writer, off: writer ? null : (rows.find((r) => r.reason)?.reason ?? null) };
}

/** The Shots a written plan would create, in order: each one's title, and how close it is on whom, saying what. */
function plannedShots(
  record: ShotListProposal,
  review: ShotListReview,
): Array<{ title: string; detail: string }> {
  if (!record.plan) return [];
  const name = new Map(record.context.characters.map((c) => [c.key, c.name]));
  return review.items.filter(isIncluded).map((item) => {
    const s = effectiveShot(record.plan!, item);
    const people = s.characterKeys.map((k) => name.get(k)).filter((x): x is string => Boolean(x));
    const lines = s.dialogueKeys.length;
    return {
      title: s.title.trim() || "Untitled shot",
      detail: [
        label(s.shotSize),
        people.length ? people.join(", ") : "no one in frame",
        lines ? `${lines} line${lines === 1 ? "" : "s"}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
    };
  });
}

/** Everyone the Shots of a written plan put in frame (as the creator would create them), with what each wears. */
function plannedWardrobe(
  data: ProjectData,
  scene: Scene,
  record: ShotListProposal,
  review: ShotListReview,
): SceneWardrobe[] {
  const keys = new Set<string>();
  if (record.plan)
    for (const item of review.items.filter(isIncluded))
      for (const k of effectiveShot(record.plan, item).characterKeys) keys.add(k);
  const out: SceneWardrobe[] = [];
  for (const c of record.context.characters) {
    if (!keys.has(c.key)) continue;
    const character = data.characters.find((x) => x.id === c.id && !x.trashedAt);
    if (character) out.push(characterWardrobe(data, character, scene));
  }
  return out;
}
