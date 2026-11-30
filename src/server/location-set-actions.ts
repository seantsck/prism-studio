"use server";

import { revalidatePath } from "next/cache";
import { isGenerationSubmitError } from "@/data/generation-repository";
import {
  isKeyOfView,
  locationSetKey,
  locationSetSlots,
  locationSetViewOfKey,
  misplacedScenes,
  withSlot,
  type LocationSetView,
} from "@/domain/location-set";
import { userPrice } from "@/domain/pricing/user-price";
import { sceneSchema } from "@/domain/schemas";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { getGenerationRepo } from "./generation";
import { locationAttempts, planOf, prepareLocationSetView } from "./location-set";
import { getRepo, requireProjectFresh } from "./repo";
import { subjectImageAssetIds } from "./subject-image-sources";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const ACTIVE = new Set(["queued", "submitting", "submitted", "processing", "ingesting"]);
const refresh = (slug: string) => revalidatePath(`/projects/${slug}`, "layout");

/** What starting a Location's pictures says: which started, which wait (for the main view, or a free slot). */
export type LocationSetResult =
  | { ok: true; message: string; started: string[]; waiting: string[]; afterMain?: string }
  | Exclude<ActionResult, { ok: true }>;

async function loadLocation(form: FormData) {
  const slug = str(form, "projectSlug");
  const user = await requireUser();
  const data = await requireProjectFresh(slug);
  const location = data.locations.find((l) => l.id === str(form, "locationId") && !l.trashedAt);
  if (!location) throw new UserFacingError("That location is not in this project.");
  return { slug, user, data, location };
}

/**
 * Make the ticked pictures of a Location (the ones its scenes need), priced again here exactly as shown; the
 * creator's confirmed total must cover what starts, or nothing does. The main view goes first and the others wait for
 * it (`afterMain`), then are made from its picture so every picture shows the same place; pictures that do not fit the
 * project's running limit wait for a slot. Nothing waiting is started or charged. A picture already being made is
 * never started again; one made again replaces the current one once it starts (that one stays among the pictures made).
 */
async function makeLocationSet_impl(form: FormData): Promise<LocationSetResult> {
  const { slug, user, data, location } = await loadLocation(form);
  if (location.locked)
    throw new UserFacingError(`${location.name} is locked. Unlock it to make its pictures.`);
  const plan = planOf(data, location);
  const asked = new Set(str(form, "views").split(","));
  const views = plan.filter((v) => asked.has(v.id));
  if (views.length === 0) throw new UserFacingError("Choose which pictures to make.");
  const label = (v: LocationSetView) => v.label.toLowerCase();
  const model = str(form, "model");
  const batch = str(form, "batchId").slice(0, 12) || crypto.randomUUID().slice(0, 12);
  const userId = user.kind === "supabase" ? user.id : null;
  const generation = await getGenerationRepo();

  const attempts = await locationAttempts(location.id);
  const busy = views.find((v) =>
    attempts.some((a) => a.job && ACTIVE.has(a.job.status) && isKeyOfView(a.job.idempotencyKey, v.id)),
  );
  if (busy) throw new UserFacingError(`The ${label(busy)} is already being made. Nothing was started.`);

  // the pictures waiting for a main view made in the same run: started from its picture once it is ready
  let fromMain: string | null = null;
  const afterMain = str(form, "fromMain");
  if (afterMain) {
    const main = await generation.getSubjectImageAttempt(afterMain);
    if (!main || main.attempt.locationId !== location.id)
      throw new UserFacingError(
        "The main view these were waiting for no longer exists. Nothing was started.",
      );
    if (main.attempt.status === "succeeded")
      fromMain = (main.outputs.find((o) => o.output.role === "primary") ?? main.outputs[0])?.asset.id ?? null;
    else if (["failed", "cancelled"].includes(main.attempt.status))
      throw new UserFacingError(
        "The main view did not finish, so the pictures waiting for it were not started. Nothing was charged for them.",
      );
    else
      return {
        ok: true,
        started: [],
        waiting: views.map((v) => v.id),
        afterMain,
        message: "Waiting for the main view: the others are made from it once it is ready.",
      };
  }
  const mainFirst = !afterMain && views.some((v) => v.id === "main") && views.length > 1;
  const now = mainFirst ? views.filter((v) => v.id === "main") : views;
  const prepared = [];
  for (const v of now) {
    const p = await prepareLocationSetView(
      data,
      location,
      v,
      userId,
      locationSetKey(batch, v.id),
      model,
      fromMain,
    );
    if (!p.prepared.ok) throw new UserFacingError(`${v.label}: ${p.prepared.reasons[0]}`);
    prepared.push({ view: v, ...p });
  }
  if (prepared.some((p) => p.paid)) {
    const total = prepared.reduce((s, p) => s + (p.prepared.ok ? (p.prepared.estimate.amount ?? NaN) : 0), 0);
    const confirmed = Number(str(form, "confirmedTotalUsd"));
    if (!Number.isFinite(total))
      throw new UserFacingError("The price of these pictures could not be worked out. Nothing was started.");
    if (!str(form, "confirmedTotalUsd") || !Number.isFinite(confirmed) || confirmed + 1e-9 < total)
      throw new UserFacingError(
        `The price is now $${(userPrice(total) ?? 0).toFixed(2)}. Reload the page to see it, then confirm again. Nothing was started.`,
      );
  }
  const started: LocationSetView[] = [];
  const waiting: string[] = [];
  let mainAttempt: string | null = null;
  let held = false;
  for (const p of prepared) {
    if (!p.prepared.ok) continue;
    if (held) {
      waiting.push(p.view.id);
      continue;
    }
    try {
      const created = await generation.createSubjectImageAttempt(p.prepared.input);
      started.push(p.view);
      if (p.view.id === "main") mainAttempt = created.attempt.id;
    } catch (err) {
      if (!isGenerationSubmitError(err)) throw err;
      if (err.code === "project_busy" || err.code === "throttled") {
        held = true;
        waiting.push(p.view.id);
        continue;
      }
      throw new UserFacingError(err.message);
    }
  }
  // a picture made again replaces the current one: once its new picture has started, its place is emptied (the
  // pointer only) and the new one fills it when it finishes; if the new one fails, the old one is put back
  const slots = locationSetSlots(location, plan);
  const again = started.filter((v) => slots[v.id]);
  if (again.length) {
    let next = location;
    for (const v of again) next = { ...next, visualBible: withSlot(next, v, null) };
    await (await getRepo()).upsert(data.project.id, "locations", next);
  }
  const later = mainFirst ? views.filter((v) => v.id !== "main").map((v) => v.id) : [];
  if (started.length) refresh(slug);
  return {
    ok: true,
    started: started.map((v) => v.id),
    waiting: [...waiting, ...later],
    ...(mainFirst && mainAttempt ? { afterMain: mainAttempt } : afterMain ? { afterMain } : {}),
    message:
      started.length === 0
        ? "Every slot is busy: the pictures start on their own as slots free up. Nothing is charged until each starts."
        : mainFirst && later.length
          ? `Making the main view. The other ${later.length === 1 ? "picture waits" : `${later.length} wait`} for it and ${later.length === 1 ? "is" : "are"} made from it, so every picture shows the same place.`
          : `Making ${started.length === 1 ? `the ${label(started[0]!)}` : `${started.length} pictures`}.${waiting.length ? ` ${waiting.length} more wait for a free slot.` : ""}`,
  };
}

export async function makeLocationSet(form: FormData): Promise<LocationSetResult> {
  return (await runAction(() => makeLocationSet_impl(form), {
    name: "makeLocationSet",
  })) as LocationSetResult;
}

/** Stop the pictures being made for a Location (each in-flight one is asked to stop, like Cancel anywhere). */
async function stopLocationSet_impl(form: FormData) {
  const { slug, location } = await loadLocation(form);
  const generation = await getGenerationRepo();
  let stopped = 0;
  for (const a of await locationAttempts(location.id))
    if (a.job && ACTIVE.has(a.job.status) && locationSetViewOfKey(a.job.idempotencyKey)) {
      await generation.requestCancel(a.job.id, new Date().toISOString());
      stopped++;
    }
  refresh(slug);
  return {
    ok: true as const,
    message: stopped
      ? `Stopping ${stopped} picture${stopped === 1 ? "" : "s"}. One not yet sent to the engine is not charged.`
      : "Nothing is being made.",
  };
}

export async function stopLocationSet(form: FormData): Promise<ActionResult> {
  return runAction(() => stopLocationSet_impl(form), { name: "stopLocationSet" });
}

/**
 * Use a picture of this Location already made as one of the pictures its scenes need (the main view becomes its
 * canonical appearance). Only an empty one is filled; the picture must be this Location's own.
 */
async function chooseLocationView_impl(form: FormData) {
  const { slug, data, location } = await loadLocation(form);
  if (location.locked)
    throw new UserFacingError(`${location.name} is locked. Unlock it to change its pictures.`);
  const plan = planOf(data, location);
  const view = plan.find((v) => v.id === str(form, "view"));
  if (!view) throw new UserFacingError("Choose which picture it is.");
  const assetId = str(form, "assetId");
  const own = await subjectImageAssetIds(data, { kind: "location", locationId: location.id });
  if (!own.has(assetId)) throw new UserFacingError("That picture is not one of this location's.");
  if (locationSetSlots(location, plan)[view.id])
    throw new UserFacingError(
      `${location.name} already has a ${view.label.toLowerCase()}. Nothing was changed.`,
    );
  await (
    await getRepo()
  ).upsert(data.project.id, "locations", { ...location, visualBible: withSlot(location, view, assetId) });
  refresh(slug);
  return { ok: true as const, message: `Used as the ${view.label.toLowerCase()}.` };
}

export async function chooseLocationView(form: FormData): Promise<ActionResult> {
  return runAction(() => chooseLocationView_impl(form), { name: "chooseLocationView" });
}

/**
 * Move the scenes whose headings name another of the project's Locations ("… - GYMNASIUM - …" under the school) to
 * that Location. Only the scenes the creator was shown are moved, and only while they are still where they were.
 */
async function moveScenesToLocation_impl(form: FormData) {
  const { slug, data, location } = await loadLocation(form);
  const to = str(form, "toLocationId");
  const offer = misplacedScenes(data, location).find((m) => m.toId === to);
  if (!offer) throw new UserFacingError("Those scenes are no longer here. Nothing was moved.");
  const wanted = new Set(form.getAll("sceneId").map(String));
  const repo = await getRepo();
  let moved = 0;
  for (const s of data.scenes)
    if (wanted.has(s.id) && offer.sceneIds.includes(s.id) && s.locationId === location.id) {
      await repo.upsert(data.project.id, "scenes", sceneSchema.parse({ ...s, locationId: to }));
      moved++;
    }
  refresh(slug);
  return { ok: true as const, message: `Moved ${moved} scene${moved === 1 ? "" : "s"} to ${offer.toName}.` };
}

export async function moveScenesToLocation(form: FormData): Promise<ActionResult> {
  return runAction(() => moveScenesToLocation_impl(form), { name: "moveScenesToLocation" });
}
