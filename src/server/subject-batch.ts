import "server-only";
import { getGenerationConfig, getGenerationRepo } from "./generation";

/**
 * The waiting list for every other batch (lines, sounds, music, backgrounds; docs/film-waiting-list.md): each item
 * confirmed is sent in order. The first take the project's free slots; every other one is created now and waits on
 * the server, and the worker starts it when a slot frees up. The twin of shot-batch.ts for work that is not a Shot's.
 */
export type SubjectSend =
  | { ok: true; attemptId: string }
  | {
      ok: false;
      why: string;
      /** only every slot taken, or too many at once: sent again onto the list */ later: boolean;
    };

export interface SubjectBatch {
  started: string[];
  waiting: string[];
  skipped: Array<{ id: string; why: string }>;
  /** the tries this batch created (to tell the creator when they are all done) */
  tries: string[];
}

export async function sendSubjectBatch<T extends { id: string }>(
  projectId: string,
  todo: T[],
  send: (t: T, waitForSlot: boolean) => Promise<SubjectSend>,
): Promise<SubjectBatch> {
  const generation = await getGenerationRepo();
  let free = Math.max(
    0,
    getGenerationConfig().limits.maxActivePerProject -
      (await generation.listActiveProjectJobs(projectId)).length,
  );
  const out: SubjectBatch = { started: [], waiting: [], skipped: [], tries: [] };
  for (const t of todo) {
    let res = await send(t, free <= 0);
    // a slot taken at the last second: onto the list instead
    if (!res.ok && res.later && free > 0) {
      free = 0;
      res = await send(t, true);
    }
    if (res.ok) {
      out.tries.push(res.attemptId);
      if (free > 0) {
        out.started.push(t.id);
        free--;
      } else out.waiting.push(t.id);
    } else out.skipped.push({ id: t.id, why: res.why });
  }
  return out;
}
