import "server-only";
import { CandidateError } from "@/data/candidates-repository";
import type { ProjectData } from "@/domain/schemas";
import {
  CandidateSetBlockedError,
  type CandidateSetPlan,
  type CandidateSubmitResult,
} from "@/generation/candidate-set";
import { UserFacingError } from "./action-result";
import { getGenerationConfig, getGenerationRepo } from "./generation";
import { requireProjectFresh } from "./repo";

/**
 * ONE PRESS, THE SERVER KEEPS THE REST (docs/film-waiting-list.md), for every batch of Shot work (clips, pictures,
 * redone pictures): each confirmed Shot is sent in order. The first take the project's free slots; every other one is
 * created now as a try whose job waits on the server, and the worker starts it when a slot frees up. Nothing here
 * depends on the page staying open.
 *
 * If the project changed while the batch is being sent (a clip or picture finishing adds an asset, say) a Shot is
 * planned again from the project as it is now, and never sent at a higher price than the one confirmed for it.
 */
export interface BatchPlan {
  shot: { id: string; shotCode: string };
  plan: CandidateSetPlan;
}

export interface BatchResult {
  started: string[];
  waiting: string[];
  skipped: Array<{ id: string; why: string }>;
  /** the tries this batch created (to tell the creator when they are all done) */
  tries: string[];
}

export const costOfPlan = (p: CandidateSetPlan) => (p.spend.paidCount > 0 ? (p.spend.totalUsd ?? NaN) : 0);

export async function sendShotBatch<T extends BatchPlan>(args: {
  slug: string;
  /** the Shots confirmed, in order, each with the price confirmed for it */
  order: Array<{ id: string; code: string; usd: number }>;
  /** plans every Shot of the batch from the project as it is now; `why` says why one can no longer be sent */
  plan: (data: ProjectData) =>
    | { todo: Map<string, T>; why: Map<string, string> }
    | Promise<{
        todo: Map<string, T>;
        why: Map<string, string>;
      }>;
  /** sends one Shot (`projectRevision` read before `data`) */
  submit: (
    t: T,
    data: ProjectData,
    projectRevision: string,
    waitForSlot: boolean,
  ) => Promise<CandidateSubmitResult>;
}): Promise<BatchResult> {
  const generation = await getGenerationRepo();
  const config = getGenerationConfig();
  let revision = "";
  let data: ProjectData | null = null;
  let plans = new Map<string, T>();
  let why = new Map<string, string>();
  const refresh = async () => {
    const r = await generation.projectRevision(args.slug);
    if (!r) throw new UserFacingError("That project no longer exists.");
    revision = r.revision;
    data = await requireProjectFresh(args.slug);
    ({ todo: plans, why } = await args.plan(data));
  };
  await refresh();
  let free = Math.max(
    0,
    config.limits.maxActivePerProject - (await generation.listActiveProjectJobs(data!.project.id)).length,
  );

  const out: BatchResult = { started: [], waiting: [], skipped: [], tries: [] };
  for (const { id, code, usd } of args.order) {
    let outcome = "";
    // at most: once into a free slot, once more after the project moved, once onto the waiting list
    for (let attempt = 0; attempt < 3 && !outcome; attempt++) {
      const t = plans.get(id);
      if (!t) {
        outcome = why.get(id) ?? `${code}: it can no longer be made.`;
        break;
      }
      if (costOfPlan(t.plan) > usd + 1e-9) {
        outcome = `${code}: its price went up since you confirmed it; ask again to see the new price.`;
        break;
      }
      const toWait = free <= 0;
      try {
        const res = await args.submit(t, data!, revision, toWait);
        if (res.submitted > 0) {
          for (const m of res.view.members) if (m.attemptId) out.tries.push(m.attemptId);
          outcome = toWait ? "waiting" : "started";
          if (!toWait) free--;
          break;
        }
        const failure = res.failed[0];
        if (failure?.code === "project_busy" || failure?.code === "throttled") free = 0;
        else if (failure?.code === "stale_package" || failure?.code === "stale_shot") await refresh();
        else outcome = `${code}: ${failure?.error ?? "it could not be started"}`;
      } catch (err) {
        if (!(err instanceof CandidateSetBlockedError) && !(err instanceof CandidateError)) throw err;
        outcome = `${code}: ${err.message}`;
      }
    }
    if (outcome === "started") out.started.push(id);
    else if (outcome === "waiting") out.waiting.push(id);
    else out.skipped.push({ id, why: outcome || `${code}: it could not be sent. Ask again.` });
  }
  return out;
}
