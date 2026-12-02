"use server";

import { revalidatePath } from "next/cache";
import { CandidateError } from "@/data/candidates-repository";
import { isOffered } from "@/domain/generation/models/offered";
import { MAX_REDO_NOTE, redoDirectionText } from "@/domain/picture-redo";
import { userPrice } from "@/domain/pricing/user-price";
import type { Episode, ProjectData, Shot } from "@/domain/schemas";
import { episodeShots, framedShotIds } from "@/domain/shot-ready";
import {
  CandidateSetBlockedError,
  planCandidateSet,
  submitCandidateSet,
  type CandidateSelection,
  type CandidateSetPlan,
} from "@/generation/candidate-set";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { getCandidateRepo } from "./candidates";
import { EPISODE_REDO_PURPOSE, pictureTries } from "./episode-frames";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";
import { requireProjectFresh } from "./repo";

/**
 * REDO PICTURES (docs/redo-pictures.md), the write side. The creator names Shots whose picture is wrong, who in each
 * does not look like themselves and what else to change; each is drawn again through the Shot page's own path (a
 * one-model Production Frame candidate set: same gate, same price, same worker) with that as its creator direction.
 *
 *   quoteRedo     the price of redoing the Shots asked for (nothing is started)
 *   redoPictures  starts them, at the total the creator confirmed; only as many as the project has free slots, the
 *                 rest reported as waiting (not started, not charged) and sent again by the page
 *
 * A finished redo becomes the Shot's picture (autoUseShotPictures) unless a picture was chosen after it was asked for;
 * the picture it replaces stays one of the Shot's pictures.
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const MAX_SHOTS = 60;
/** the repository's reasons that mean "not now": the same Shot is simply asked for again a little later */
const LATER = new Set(["project_busy", "throttled", "stale_package", "stale_shot"]);

interface RedoItem {
  shotId: string;
  characterIds: string[];
  note: string;
}

function itemsOf(form: FormData): RedoItem[] {
  let raw: unknown;
  try {
    raw = JSON.parse(str(form, "items") || "[]");
  } catch {
    throw new UserFacingError("Choose the shots to redo again.");
  }
  if (!Array.isArray(raw) || raw.length === 0) throw new UserFacingError("Choose the shots to redo.");
  if (raw.length > MAX_SHOTS) throw new UserFacingError(`Redo at most ${MAX_SHOTS} shots at once.`);
  return raw.map((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    return {
      shotId: String(o.shotId ?? ""),
      characterIds: Array.isArray(o.characterIds) ? o.characterIds.map(String).slice(0, 12) : [],
      note: String(o.note ?? "").slice(0, MAX_REDO_NOTE),
    };
  });
}

function engineOf(form: FormData) {
  const model = str(form, "model");
  const slash = model.indexOf("/");
  const selection = { provider: model.slice(0, Math.max(0, slash)), modelId: model.slice(slash + 1) };
  const engine = slash > 0 ? getRegistry().model(selection.provider, selection.modelId) : undefined;
  if (!engine || !isOffered(selection.provider, selection.modelId) || !engine.capabilities.image)
    throw new UserFacingError("Choose an engine for the pictures.");
  return selection;
}

interface Planned {
  todo: Array<{ shot: Shot; plan: CandidateSetPlan; selection: CandidateSelection }>;
  skipped: Array<{ id: string; why: string }>;
}

/** Each Shot asked for, planned exactly as its own page would plan a picture with this direction. */
async function planRedo(data: ProjectData, episode: Episode, form: FormData): Promise<Planned> {
  const items = itemsOf(form);
  const engine = engineOf(form);
  const fresh = str(form, "fresh") === "1";
  const registry = getRegistry();
  const config = getGenerationConfig();
  const outcomes = await (await getCandidateRepo()).listOutcomeRecords(data.project.id);
  const framed = framedShotIds(data);
  const shots = new Map(episodeShots(data, episode.id).map((s) => [s.id, s]));
  const names = new Map(data.characters.map((c) => [c.id, c.name]));
  const todo: Planned["todo"] = [];
  const skipped: Planned["skipped"] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const shot = shots.get(item.shotId);
    if (!shot || seen.has(shot.id)) continue;
    seen.add(shot.id);
    const why = (text: string) => skipped.push({ id: shot.id, why: `${shot.shotCode}: ${text}` });
    if (!framed.has(shot.id)) {
      why("it has no picture yet: make it with Pictures for every shot.");
      continue;
    }
    if (pictureTries(data, shot.id).some((a) => a.status === "queued" || a.status === "running")) {
      why("a picture of it is being made already.");
      continue;
    }
    // only people in the Shot are named
    const inShot = new Set(shot.characters.map((c) => c.characterId));
    const people = item.characterIds.filter((id) => inShot.has(id)).map((id) => names.get(id) ?? "");
    const text = redoDirectionText(people, item.note);
    if (!text) {
      why("say who does not look like themselves, or what to change.");
      continue;
    }
    const selection: CandidateSelection = {
      ...engine,
      direction: { kind: "additional", text },
      freshFromReferences: fresh,
    };
    const plan = planCandidateSet({
      data,
      shotId: shot.id,
      registry,
      config,
      selections: [selection],
      outcomes,
      purpose: "production_frame",
    });
    if (plan.allowed) todo.push({ shot, plan, selection });
    else if (fresh && plan.blockers.some((b) => /needs at least one reference image/i.test(b)))
      why(
        "drawn fresh, it has no reference pictures of its people or place to draw from. Turn off “Draw the people fresh” to change its picture instead.",
      );
    else why(plan.blockers[0] ?? "it cannot be drawn right now.");
  }
  return { todo, skipped };
}

const costOf = (p: CandidateSetPlan) => (p.spend.paidCount > 0 ? (p.spend.totalUsd ?? NaN) : 0);

export type RedoQuote =
  | { ok: true; shots: Array<{ id: string; usd: number }>; skipped: Array<{ id: string; why: string }> }
  | Exclude<ActionResult, { ok: true }>;

async function quoteRedo_impl(form: FormData): Promise<RedoQuote> {
  const data = await requireProjectFresh(str(form, "projectSlug"));
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  const { todo, skipped } = await planRedo(data, episode, form);
  const shots = todo.map((t) => ({ id: t.shot.id, usd: costOf(t.plan) }));
  if (shots.some((s) => !Number.isFinite(s.usd)))
    throw new UserFacingError("The price of these pictures could not be worked out. Nothing was started.");
  return { ok: true, shots, skipped };
}

export type RedoResult =
  | {
      ok: true;
      message: string;
      started: string[];
      waiting: string[];
      skipped: Array<{ id: string; why: string }>;
    }
  | Exclude<ActionResult, { ok: true }>;

async function redoPictures_impl(form: FormData): Promise<RedoResult> {
  const slug = str(form, "projectSlug");
  const user = await requireUser();
  const generation = await getGenerationRepo();
  const candidates = await getCandidateRepo();
  // read before the project itself: a submission is refused if what a picture is made from changed in between
  const revision = await generation.projectRevision(slug);
  if (!revision) throw new UserFacingError("That project no longer exists.");
  const data = await requireProjectFresh(slug);
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  const config = getGenerationConfig();
  const registry = getRegistry();
  const { todo, skipped } = await planRedo(data, episode, form);

  if (todo.some((t) => t.plan.spend.paidCount > 0)) {
    const total = todo.reduce((s, t) => s + costOf(t.plan), 0);
    const raw = str(form, "confirmedTotalUsd");
    const confirmed = Number(raw);
    if (!Number.isFinite(total))
      throw new UserFacingError("The price of these pictures could not be worked out. Nothing was started.");
    if (!raw || !Number.isFinite(confirmed) || confirmed + 1e-9 < total) {
      const price = todo.reduce((s, t) => s + (userPrice(costOf(t.plan)) ?? 0), 0);
      throw new UserFacingError(
        `The price is now $${price.toFixed(2)}. Confirm again to redo these pictures. Nothing was started.`,
      );
    }
  }

  const active = await generation.listActiveProjectJobs(data.project.id);
  let free = Math.max(0, config.limits.maxActivePerProject - active.length);
  const started: string[] = [];
  const waiting: string[] = [];
  let held = false;
  for (const t of todo) {
    if (held || free <= 0) {
      waiting.push(t.shot.id);
      continue;
    }
    try {
      const out = await submitCandidateSet({
        data,
        shotId: t.shot.id,
        registry,
        config,
        generation,
        candidates,
        selections: [t.selection],
        acknowledgeAll: true,
        confirmedTotalUsd: t.plan.spend.paidCount > 0 ? t.plan.spend.totalUsd : null,
        title: "Picture of the shot, redone",
        // the mark by which a finished redo replaces the Shot's picture (see autoUseShotPictures)
        purpose: EPISODE_REDO_PURPOSE,
        userId: user.kind === "supabase" ? user.id : null,
        projectRevision: revision.revision,
        generationPurpose: "production_frame",
      });
      if (out.submitted > 0) {
        started.push(t.shot.id);
        free--;
        continue;
      }
      const failure = out.failed[0];
      if (failure?.code && LATER.has(failure.code)) {
        held = true;
        waiting.push(t.shot.id);
      } else
        skipped.push({
          id: t.shot.id,
          why: `${t.shot.shotCode}: ${failure?.error ?? "it could not be started"}`,
        });
    } catch (err) {
      if (!(err instanceof CandidateSetBlockedError) && !(err instanceof CandidateError)) throw err;
      skipped.push({ id: t.shot.id, why: `${t.shot.shotCode}: ${err.message}` });
    }
  }
  if (started.length) revalidatePath(`/projects/${slug}`, "layout");
  const s = (n: number) => (n === 1 ? "" : "s");
  const not = skipped.length
    ? ` Not redone: ${skipped
        .slice(0, 3)
        .map((x) => x.why)
        .join("; ")}.`
    : "";
  return {
    ok: true,
    started,
    waiting,
    skipped,
    message:
      started.length === 0
        ? waiting.length
          ? "Every slot is busy: the pictures start on their own as slots free up. Nothing is charged until each starts."
          : not.trim() || "Nothing to redo."
        : `Redoing ${started.length} picture${s(started.length)}.${waiting.length ? ` ${waiting.length} more wait${waiting.length === 1 ? "s" : ""} for a free slot.` : ""}${not}`,
  };
}

export async function quoteRedo(form: FormData): Promise<RedoQuote> {
  return (await runAction(() => quoteRedo_impl(form), { name: "quoteRedo" })) as RedoQuote;
}

export async function redoPictures(form: FormData): Promise<RedoResult> {
  return (await runAction(() => redoPictures_impl(form), { name: "redoPictures" })) as RedoResult;
}
