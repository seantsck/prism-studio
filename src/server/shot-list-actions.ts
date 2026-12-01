"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { ShotListError, type ShotListProposal } from "@/data/shot-list-repository";
import { WritingError } from "@/data/writing-repository";
import { characterWardrobe } from "@/domain/episode-shots";
import type { ProjectData, Scene } from "@/domain/schemas";
import { sceneSnapshot, SHOT_LIST_SCHEMA_VERSION, type ShotPlanScope } from "@/domain/story/shot-list";
import {
  duplicateItem,
  moveItem,
  planShotListApply,
  reviewOfShotList,
  SHOT_EDITABLE,
  splitItem,
  type ShotListReview,
} from "@/domain/story/shot-list-review";
import { sourceFingerprint } from "@/domain/story/source";
import { canonical } from "@/domain/story/writing";
import { SHOT_PLANNER_PROMPT_VERSION } from "@/story/shot-planner-prompt";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { getRepo, requireProjectFresh } from "./repo";
import { actorId } from "./script-sync";
import { quoteScenePlan, shotPlanEstimate } from "./shot-plan-quote";
import { getShotListRepo, getStoryRegistry, getWritingRepo } from "./story";
import { authorizeStorySpend, chooseStoryModel } from "./story-spend";

/**
 * Phase 5B-S4: Scene → Plan Shots with Prism → Shot List Proposal → review → Apply. These actions QUEUE planning (the
 * Story worker calls the provider), keep the creator's review, and apply ONLY what the creator approved through
 * deterministic code (`planShotListApply`). The model never writes Shots; existing Shots change only through an
 * explicit, confirmed "Replace"; nothing is ever deleted.
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const refresh = (slug: string) => revalidatePath(`/projects/${slug}`, "layout");
const now = () => new Date().toISOString();

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ShotListError || err instanceof WritingError) throw new UserFacingError(err.message);
    throw err;
  }
}

function sceneOf(data: ProjectData, id: string): { scene: Scene; episode: ProjectData["episodes"][number] } {
  const scene = data.scenes.find((s) => s.id === id && s.projectId === data.project.id);
  const episode = scene ? data.episodes.find((e) => e.id === scene.episodeId) : undefined;
  if (!scene || !episode) throw new UserFacingError("Choose one of this project's Scenes.");
  return { scene, episode };
}

/**
 * Queue a Shot List for the Scene's CURRENT accepted screenplay (a whole list, or one Shot of an earlier version).
 * Spend (S2's controls): the explicit "Confirm total", or the capped allowance of the Episode's live writing session,
 * the per-request ceiling, and the worker's re-check.
 */
async function queuePlan(
  form: FormData,
  data: ProjectData,
  scene: Scene,
  scope: ShotPlanScope,
  parent: ShotListProposal | null,
  /** the Episode's script revisions, when the caller already read them (many Scenes of one Episode at once) */
  known?: () => Promise<Array<{ id: string; text: string }>>,
): Promise<ShotListProposal> {
  const episode = data.episodes.find((e) => e.id === scene.episodeId)!;
  const registry = getStoryRegistry();
  const model = chooseStoryModel(registry, str(form, "model"));
  const basePlan = scope.kind === "shot" ? (parent?.plan ?? null) : null;
  const estimate = shotPlanEstimate(data, scene, model, scope, basePlan);
  if (!estimate)
    throw new UserFacingError(
      "This Scene is not in the Episode's screenplay. Check its heading on the Script page.",
    );
  const { snap, inputTokens, maxOutputTokens, usd } = estimate;
  if (scope.kind === "shot") {
    if (!parent?.plan) throw new UserFacingError("Regenerate a Shot of a written shot list.");
    if (parent.sceneFingerprint !== snap.sceneFingerprint)
      throw new UserFacingError(
        "The Scene's screenplay changed since this plan. Re-plan the whole Scene instead.",
      );
  }
  const { confirmedUsd, spendAuthorization } = await authorizeStorySpend({
    form,
    registry,
    model,
    projectId: data.project.id,
    episodeId: episode.id,
    usd,
    inputTokens,
    maxOutputTokens,
  });
  const revisions = known
    ? await known()
    : await (await getWritingRepo({ startInlineWorker: false })).listRevisions(data.project.id, episode.id);
  const latest = revisions[0];
  const repo = await getShotListRepo();
  return guarded(async () =>
    repo.create({
      id: randomUUID(),
      projectId: data.project.id,
      episodeId: episode.id,
      sceneId: scene.id,
      parentId: parent?.id ?? null,
      scope,
      basePlan,
      episodeFingerprint: snap.episodeFingerprint,
      sceneFingerprint: snap.sceneFingerprint,
      baseRevisionId:
        latest && sourceFingerprint(canonical(latest.text)) === snap.episodeFingerprint ? latest.id : null,
      sceneText: snap.sceneText,
      context: snap.context,
      provider: model.provider,
      model: model.modelId,
      schemaVersion: SHOT_LIST_SCHEMA_VERSION,
      promptVersion: SHOT_PLANNER_PROMPT_VERSION,
      estimate: { inputTokens, maxOutputTokens, usd },
      confirmedUsd,
      spendAuthorization,
      createdBy: await actorId(),
      createdAt: now(),
    }),
  );
}

const planUrl = (data: ProjectData, scene: Scene, proposalId: string) =>
  `/projects/${data.project.slug}/episodes/${data.episodes.find((e) => e.id === scene.episodeId)!.slug}/scenes/${scene.id}/plan?proposal=${proposalId}`;

/** PLAN SHOTS WITH PRISM (or Re-plan Shots): a whole new list for the Scene's current screenplay. */
async function plan_impl(form: FormData) {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const { scene } = sceneOf(data, str(form, "sceneId"));
  const repo = await getShotListRepo();
  const latest = (await repo.listForScene(data.project.id, scene.id))[0] ?? null;
  const record = await queuePlan(form, data, scene, { kind: "full" }, latest);
  refresh(slug);
  redirect(planUrl(data, scene, record.id));
}

export async function planShotsWithPrism(form: FormData): Promise<ActionResult> {
  return runAction(() => plan_impl(form), { name: "planShotsWithPrism" });
}

async function loadReview(form: FormData) {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const repo = await getShotListRepo();
  const record = await repo.get(data.project.id, str(form, "proposalId"));
  if (!record) throw new UserFacingError("That shot list no longer exists.");
  const { scene, episode } = sceneOf(data, record.sceneId);
  if (record.status === "applied") throw new UserFacingError("This shot list was already applied.");
  if (record.status !== "ready" || !record.plan)
    throw new UserFacingError("This shot list is not ready yet.");
  const parent = record.parentId ? await repo.get(data.project.id, record.parentId) : null;
  const base = reviewOfShotList(record, parent)!;
  return {
    slug,
    data,
    repo,
    record,
    scene,
    episode,
    review: reviewFromForm(form, base, data, scene, record.plan),
  };
}

/** The review form → a review (only known items and fields; decisions only towards this Scene's Shots). */
function reviewFromForm(
  form: FormData,
  base: ShotListReview,
  data: ProjectData,
  scene: Scene,
  plan: NonNullable<ShotListProposal["plan"]>,
): ShotListReview {
  if (str(form, "reviewPresent") !== "1") return base;
  const sceneShots = new Set(data.shots.filter((s) => s.sceneId === scene.id).map((s) => s.id));
  return {
    version: 1,
    confirmReplace: str(form, "confirmReplace") === "on",
    items: base.items.map((it) => {
      // an edit is recorded only when it differs from what Prism proposed
      const proposed = plan.shots.find((s) => s.key === it.key);
      const edits: ShotListReview["items"][number]["edits"] = { ...it.edits };
      for (const f of SHOT_EDITABLE) {
        const v = form.get(`edit:${it.id}:${f}`);
        if (v == null) continue;
        const value = String(v).slice(0, 600);
        if (proposed && value === String(proposed[f])) delete edits[f];
        else edits[f] = value;
      }
      const decision = str(form, `decision:${it.id}`);
      return {
        ...it,
        selected: form.get(`include:${it.id}`) === "on",
        rejected: form.get(`reject:${it.id}`) === "on",
        edits,
        decision: sceneShots.has(decision) ? { kind: "replace", shotId: decision } : { kind: "create" },
      };
    }),
  };
}

/** What everyone a shot list can put in frame wears in its Scene: the Looks step's choice, or the creator's. */
function wardrobeOf(
  data: ProjectData,
  scene: Scene,
  record: ShotListProposal,
  chosen: (characterId: string) => string | null | undefined = () => undefined,
): Map<string, string | null> {
  const looks = new Map<string, string | null>();
  for (const c of record.context.characters) {
    const character = data.characters.find((x) => x.id === c.id && !x.trashedAt);
    if (!character) continue;
    const w = characterWardrobe(data, character, scene);
    const pick = chosen(c.id);
    // the creator's choice counts only when it is one of this character's Looks ("" = no Look)
    looks.set(c.id, pick === "" ? null : pick && w.looks.some((l) => l.id === pick) ? pick : w.lookId);
  }
  return looks;
}

/**
 * Creates (and, where the creator approved it, replaces) the Shots of ONE reviewed shot list, each new Shot with its
 * people dressed for the Scene; the proposal then freezes. Refused when the Scene's screenplay changed since it was
 * planned.
 */
async function applyRecord(args: {
  data: ProjectData;
  repo: Awaited<ReturnType<typeof getShotListRepo>>;
  record: ShotListProposal;
  scene: Scene;
  review: ShotListReview;
  looks: ReadonlyMap<string, string | null>;
}) {
  const { data, repo, record, scene, review } = args;
  const episode = data.episodes.find((e) => e.id === scene.episodeId)!;
  const snap = sceneSnapshot(data, episode, scene);
  if (!snap || snap.sceneFingerprint !== record.sceneFingerprint)
    throw new UserFacingError(
      "The Scene's screenplay changed after Prism planned these Shots. Re-plan Shots for the current screenplay.",
    );
  const plan = planShotListApply({
    proposalId: record.id,
    proposalVersion: record.version,
    plan: record.plan!,
    review,
    context: record.context,
    data,
    scene,
    now: now(),
    looks: args.looks,
  });
  if (plan.errors.length) throw new UserFacingError(plan.errors.slice(0, 3).join(" "));
  const projectRepo = await getRepo();
  for (const s of [...plan.update, ...plan.create]) await projectRepo.upsert(data.project.id, "shots", s);
  await guarded(() =>
    repo.markApplied(
      data.project.id,
      record.id,
      {
        ...plan.summary,
        createdShotIds: plan.create.map((s) => s.id),
        replacedShotIds: plan.update.map((s) => s.id),
        codes: [...plan.update, ...plan.create].map((s) => s.shotCode),
      },
      now(),
    ),
  );
  return plan.summary;
}

/** APPLY: deterministic Prism Shots for exactly what the creator approved; the proposal then freezes. */
async function apply_impl(form: FormData): Promise<ActionResult> {
  const { slug, data, repo, record, scene, review } = await loadReview(form);
  await guarded(() => repo.saveReview(data.project.id, record.id, review));
  const s = await applyRecord({ data, repo, record, scene, review, looks: wardrobeOf(data, scene, record) });
  refresh(slug);
  return {
    ok: true,
    message: `Applied: ${s.created} Shot${s.created === 1 ? "" : "s"} created${s.replaced ? `, ${s.replaced} replaced in place` : ""}.`,
  };
}

/** The review form's buttons: Save, Apply, Select all / none, move, split, duplicate, regenerate one / all. */
async function submit_impl(form: FormData): Promise<ActionResult | void> {
  const intent = str(form, "intent");
  if (intent === "apply") return apply_impl(form);
  const { slug, data, repo, record, scene, review } = await loadReview(form);
  const [op, id = ""] = intent.split(":");
  if (op === "regen" || op === "regenerate_all") {
    await guarded(() => repo.saveReview(data.project.id, record.id, review));
    const scope: ShotPlanScope =
      op === "regen"
        ? {
            kind: "shot",
            key: review.items.find((i) => i.id === id)?.key ?? id,
            note: str(form, `regenNote:${id}`).slice(0, 400),
          }
        : { kind: "full" };
    const next = await queuePlan(form, data, scene, scope, record);
    refresh(slug);
    redirect(planUrl(data, scene, next.id));
  }
  let next = review;
  if (op === "up") next = moveItem(review, id, -1);
  else if (op === "down") next = moveItem(review, id, 1);
  else if (op === "split") next = splitItem(review, id, record.plan!);
  else if (op === "duplicate") next = duplicateItem(review, id);
  else if (op === "select_all" || op === "select_none")
    next = {
      ...review,
      items: review.items.map((i) => ({
        ...i,
        selected: op === "select_all",
        rejected: op === "select_all" ? false : i.rejected,
      })),
    };
  else if (op !== "save") throw new UserFacingError("Choose what to do with the shot list.");
  await guarded(() => repo.saveReview(data.project.id, record.id, next));
  refresh(slug);
  return { ok: true, message: op === "save" ? "Review saved" : "Updated" };
}

export async function submitShotListReview(form: FormData): Promise<ActionResult> {
  return runAction(() => submit_impl(form), { name: "submitShotListReview" });
}

// ───────────────────────── a whole Episode at once ─────────────────────────

/**
 * PLAN THE SHOTS OF MANY SCENES of one Episode: one shot list per chosen Scene, each queued exactly as its own page
 * would queue it. The total shown is confirmed once; every request is then priced again on its own, and nothing is
 * queued unless all of them can be. A Scene Prism is already planning is left alone.
 */
async function planEpisode_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  const ids = new Set(form.getAll("sceneId").map(String));
  const scenes = data.scenes
    .filter((s) => s.episodeId === episode.id && ids.has(s.id))
    .sort((a, b) => a.order - b.order);
  if (scenes.length === 0) throw new UserFacingError("Choose the scenes to plan.");
  const repo = await getShotListRepo();
  const newest = new Map<string, ShotListProposal>();
  for (const p of await repo.listForEpisode(data.project.id, episode.id))
    if (!newest.has(p.sceneId)) newest.set(p.sceneId, p);
  const busy = (s: Scene) => ["queued", "running"].includes(newest.get(s.id)?.status ?? "");
  const todo = scenes.filter((s) => !busy(s));
  if (todo.length === 0) return { ok: true, message: "Prism is already planning those scenes." };
  const quotes = todo.map((s) => ({ scene: s, q: quoteScenePlan(data, s, str(form, "model") || null) }));
  for (const { scene, q } of quotes)
    if (!q.ok) throw new UserFacingError(`Scene ${scene.sceneNumber}: ${q.reason} Nothing was started.`);
  const total = quotes.reduce((n, { q }) => n + (q.ok && q.paid ? q.usd : 0), 0);
  if (total > 0) {
    const c = Number(str(form, "confirmedTotalUsd"));
    if (!str(form, "confirmedTotalUsd") || !Number.isFinite(c) || c + 1e-9 < total)
      throw new UserFacingError(
        "The price changed. Reload the page to see it, then try again. Nothing was started.",
      );
  }
  // the Episode's revisions are the same for every Scene: read once
  let read: Promise<Array<{ id: string; text: string }>> | null = null;
  const revisions = () =>
    (read ??= getWritingRepo({ startInlineWorker: false }).then((w) =>
      w.listRevisions(data.project.id, episode.id),
    ));
  let started = 0;
  const refused: string[] = [];
  try {
    for (const { scene, q } of quotes) {
      if (!q.ok) continue;
      const f = new FormData();
      f.set("projectSlug", slug);
      f.set("sceneId", scene.id);
      f.set("model", q.model);
      if (q.paid) f.set("confirmedTotalUsd", q.usd.toFixed(4));
      try {
        await queuePlan(f, data, scene, { kind: "full" }, newest.get(scene.id) ?? null, revisions);
        started++;
      } catch (err) {
        // one Scene refused (its screenplay changed this second, say) does not stop the others
        if (!(err instanceof UserFacingError)) throw err;
        refused.push(`Scene ${scene.sceneNumber}: ${err.message}`);
      }
    }
  } finally {
    if (started) refresh(slug);
  }
  const planning = `Prism is planning the shots of ${started} scene${started === 1 ? "" : "s"}`;
  if (refused.length)
    throw new UserFacingError(
      `${started ? `${planning}. Not started: ` : ""}${refused.slice(0, 3).join(" ")}${started ? "" : " Nothing was started."}`,
    );
  return { ok: true, message: `${planning}…` };
}

export async function planEpisodeShots(form: FormData): Promise<ActionResult> {
  return runAction(() => planEpisode_impl(form), { name: "planEpisodeShots" });
}

/**
 * CREATE THE SHOTS of every chosen, written shot list of one Episode: each as its review stands (everything Prism
 * proposed unless the creator changed it on the Scene's plan page), in each Scene's own order, with everyone dressed
 * for the Scene (`look:<sceneId>:<characterId>` = the creator's choice of Look, "" for none). A Scene whose screenplay
 * changed since its plan is skipped and named; the others are still created.
 */
async function createEpisode_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  const ids = [...new Set(form.getAll("proposalId").map(String))];
  if (ids.length === 0) throw new UserFacingError("Choose the scenes whose shots to create.");
  const repo = await getShotListRepo();
  const all = await repo.listForEpisode(data.project.id, episode.id);
  const order = new Map(data.scenes.map((s) => [s.id, s.order]));
  const records = all
    .filter((r) => ids.includes(r.id) && r.status === "ready" && r.plan)
    .sort((a, b) => (order.get(a.sceneId) ?? 0) - (order.get(b.sceneId) ?? 0));
  if (records.length === 0)
    throw new UserFacingError("Those shot lists are not ready any more. Reload the page.");
  let shots = 0;
  let made = 0;
  const skipped: string[] = [];
  for (const record of records) {
    const scene = data.scenes.find((s) => s.id === record.sceneId && s.episodeId === episode.id);
    if (!scene) continue;
    const parent = record.parentId ? (all.find((r) => r.id === record.parentId) ?? null) : null;
    const review = reviewOfShotList(record, parent)!;
    const chosen = (characterId: string) => {
      const v = form.get(`look:${scene.id}:${characterId}`);
      return v == null ? undefined : String(v);
    };
    try {
      const s = await applyRecord({
        data,
        repo,
        record,
        scene,
        review,
        looks: wardrobeOf(data, scene, record, chosen),
      });
      shots += s.created + s.replaced;
      made++;
    } catch (err) {
      if (!(err instanceof UserFacingError)) throw err;
      skipped.push(`Scene ${scene.sceneNumber}: ${err.message}`);
    }
  }
  refresh(slug);
  if (made === 0) throw new UserFacingError(skipped.slice(0, 3).join(" ") || "Nothing could be created.");
  return {
    ok: true,
    message: [
      `Created ${shots} shot${shots === 1 ? "" : "s"} in ${made} scene${made === 1 ? "" : "s"}.`,
      skipped.length ? `Not created: ${skipped.slice(0, 3).join(" ")}` : "",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

export async function createEpisodeShots(form: FormData): Promise<ActionResult> {
  return runAction(() => createEpisode_impl(form), { name: "createEpisodeShots" });
}
