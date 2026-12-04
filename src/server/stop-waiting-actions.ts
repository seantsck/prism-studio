"use server";

import { revalidatePath } from "next/cache";
import type { SubjectAttemptView } from "@/data/generation-repository";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { getGenerationRepo } from "./generation";
import { requireProjectFresh } from "./repo";

/**
 * STOP WHAT WAITS (docs/film-waiting-list.md) for the batches that are not a Shot's picture or clip: lines, sounds,
 * music, backgrounds. What waits its turn on the server for them (named by line, Shot or scene, or all of them) is
 * taken off the list: cancelled before it ever reached an engine, never charged. What is already being made goes on.
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const KINDS = ["voices", "sound", "music", "backgrounds"] as const;
type Kind = (typeof KINDS)[number];

async function stopWaiting_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const kind = str(form, "kind") as Kind;
  if (!KINDS.includes(kind)) throw new UserFacingError("Choose what to stop.");
  const data = await requireProjectFresh(slug);
  const only = new Set(str(form, "ids").split(",").filter(Boolean));
  const generation = await getGenerationRepo();
  const views: SubjectAttemptView[] =
    kind === "voices"
      ? await generation.listVoiceAttempts(data.project.id)
      : kind === "sound"
        ? await generation.listSoundAttempts(data.project.id)
        : kind === "music"
          ? await generation.listMusicAttempts(data.project.id)
          : await generation.listAmbienceAttempts(data.project.id);
  const subjectOf = (v: SubjectAttemptView) =>
    kind === "voices"
      ? v.attempt.dialogueLineId
      : kind === "sound"
        ? v.attempt.soundShotId
        : kind === "music"
          ? v.attempt.musicSceneId
          : v.attempt.ambienceSceneId;
  const now = new Date().toISOString();
  let stopped = 0;
  for (const v of views) {
    if (!v.job?.waitingForSlot || v.job.status !== "queued") continue;
    const subject = subjectOf(v);
    if (only.size && (!subject || !only.has(subject))) continue;
    const after = await generation.requestCancel(v.job.id, now);
    if (after?.status === "cancelled") stopped++;
  }
  revalidatePath(`/projects/${slug}`, "layout");
  return {
    ok: true,
    message: stopped
      ? `Stopped ${stopped} still waiting: never started, never charged.`
      : "Nothing was waiting its turn.",
  };
}

export async function stopWaiting(form: FormData): Promise<ActionResult> {
  return runAction(() => stopWaiting_impl(form), { name: "stopWaiting" });
}
