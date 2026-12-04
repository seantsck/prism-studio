"use server";

import { isAnimationAttempt } from "@/domain/generation/schemas";
import { episodeShots } from "@/domain/shot-ready";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { getGenerationRepo } from "./generation";
import { requireProjectFresh } from "./repo";
import { getRunNotifications, recordRun } from "./run-notifications";

/**
 * Run notifications, the creator's side (docs/run-notifications.md).
 *   turnOnPush / turnOffPush   this browser or phone gets (or no longer gets) a push when a run is done
 *   pushState                  whether this device is on
 *   tellMeWhenFilmed           a run already going (one started before notifications existed): told when it's done
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();

async function turnOnPush_impl(form: FormData): Promise<ActionResult> {
  const user = await requireUser();
  const endpoint = str(form, "endpoint");
  const p256dh = str(form, "p256dh");
  const auth = str(form, "auth");
  if (
    !/^https:\/\//.test(endpoint) ||
    endpoint.length > 1000 ||
    !p256dh ||
    p256dh.length > 200 ||
    !auth ||
    auth.length > 100
  )
    throw new UserFacingError("This browser gave an address notifications can't be sent to.");
  await (
    await getRunNotifications()
  ).savePush({ userId: user.id, endpoint, p256dh, auth, label: str(form, "label").slice(0, 200) });
  return {
    ok: true,
    message: "Notifications are on for this device. A test one should arrive within a minute.",
  };
}

async function turnOffPush_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  await (await getRunNotifications()).removePush(str(form, "endpoint"));
  return { ok: true, message: "Notifications are off for this device." };
}

async function tellMeWhenFilmed_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  const shots = new Set(episodeShots(data, episode.id).map((s) => s.id));
  const clips = new Set(
    data.attempts.filter((a) => a.shotId && shots.has(a.shotId) && isAnimationAttempt(a)).map((a) => a.id),
  );
  const jobs = await (
    await getGenerationRepo({ startInlineWorker: false })
  ).listActiveProjectJobs(data.project.id, { withWaiting: true });
  const going = jobs.filter((j) => clips.has(j.attemptId)).map((j) => j.attemptId);
  if (!going.length) return { ok: true, message: "Nothing is being filmed." };
  const store = await getRunNotifications();
  // already told about: nothing new
  const open = await store.openRuns(data.project.id);
  const covered = new Set(open.flatMap((r) => r.attemptIds));
  const fresh = going.filter((id) => !covered.has(id));
  if (!fresh.length) return { ok: true, message: "You'll be told when this run is done." };
  const ok = await recordRun({
    projectId: data.project.id,
    title: `${episode.title || "Episode"}: filming`,
    path: `/projects/${slug}/film?ep=${episode.slug}`,
    attemptIds: fresh,
  });
  if (!ok)
    throw new UserFacingError("This can't be set up yet: the notifications update isn't on the database.");
  return { ok: true, message: "You'll be told when this run is done." };
}

export async function turnOnPush(form: FormData): Promise<ActionResult> {
  return runAction(() => turnOnPush_impl(form), { name: "turnOnPush" });
}
export async function turnOffPush(form: FormData): Promise<ActionResult> {
  return runAction(() => turnOffPush_impl(form), { name: "turnOffPush" });
}
export async function tellMeWhenFilmed(form: FormData): Promise<ActionResult> {
  return runAction(() => tellMeWhenFilmed_impl(form), { name: "tellMeWhenFilmed" });
}
export async function pushState(endpoint: string): Promise<boolean> {
  try {
    await requireUser();
    return await (await getRunNotifications()).hasPush(endpoint);
  } catch {
    return false;
  }
}
