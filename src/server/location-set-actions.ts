"use server";

import { revalidatePath } from "next/cache";
import { isGenerationSubmitError } from "@/data/generation-repository";
import {
  LOCATION_SET_VIEWS,
  locationSetKey,
  locationSetRequest,
  locationSetSlots,
  locationSetViewOfKey,
  REVERSE_LABEL,
  type LocationSetViewId,
} from "@/domain/location-set";
import { locationBibleOf } from "@/domain/location-visual-bible";
import { userPrice } from "@/domain/pricing/user-price";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { getGenerationRepo } from "./generation";
import { locationAttempts, prepareLocationSetView } from "./location-set";
import { getRepo, requireProjectFresh } from "./repo";
import { subjectImageAssetIds } from "./subject-image-sources";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const ACTIVE = new Set(["queued", "submitting", "submitted", "processing", "ingesting"]);
const labelOf = (id: string) => LOCATION_SET_VIEWS.find((v) => v.id === id)?.label.toLowerCase() ?? id;

/** What starting a Location's views says: which started, which wait (for the main view, or a free slot). */
export type LocationSetResult =
  | {
      ok: true;
      message: string;
      started: LocationSetViewId[];
      waiting: LocationSetViewId[];
      afterMain?: string;
    }
  | Exclude<ActionResult, { ok: true }>;

/**
 * Make the ticked views of a Location, priced again here exactly as shown; the creator's confirmed total must cover
 * what starts, or nothing does. The main view goes first and the others wait for it (`afterMain`), then are made from
 * its picture so every view shows the same place; views that do not fit the project's running limit wait for a slot.
 * Nothing waiting is started or charged. A view already being made is never started again.
 */
async function makeLocationSet_impl(form: FormData): Promise<LocationSetResult> {
  const slug = str(form, "projectSlug");
  const user = await requireUser();
  const data = await requireProjectFresh(slug);
  const location = data.locations.find((l) => l.id === str(form, "locationId") && !l.trashedAt);
  if (!location) throw new UserFacingError("That location is not in this project.");
  if (location.locked)
    throw new UserFacingError(`${location.name} is locked. Unlock it to make its pictures.`);
  const views = [...new Set(str(form, "views").split(","))].filter((v): v is LocationSetViewId =>
    LOCATION_SET_VIEWS.some((x) => x.id === v),
  );
  if (views.length === 0) throw new UserFacingError("Choose which pictures to make.");
  const model = str(form, "model");
  const batch = str(form, "batchId").slice(0, 48) || crypto.randomUUID();
  const userId = user.kind === "supabase" ? user.id : null;
  const generation = await getGenerationRepo();

  const attempts = await locationAttempts(location.id);
  const busy = views.find((v) =>
    attempts.some(
      (a) => a.job && ACTIVE.has(a.job.status) && locationSetViewOfKey(a.job.idempotencyKey) === v,
    ),
  );
  if (busy) throw new UserFacingError(`The ${labelOf(busy)} is already being made. Nothing was started.`);

  // the views waiting for a main view made in the same run: started from its picture once it is ready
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
        waiting: views,
        afterMain,
        message: "Waiting for the main view: the others are made from it once it is ready.",
      };
  }
  const mainFirst = !afterMain && views.includes("main") && views.length > 1;
  const now = mainFirst ? (["main"] as LocationSetViewId[]) : views;
  const prepared = [];
  for (const v of now) {
    const p = await prepareLocationSetView(
      data,
      location,
      v,
      userId,
      locationSetKey(batch, v),
      model,
      fromMain,
    );
    if (!p.prepared.ok)
      throw new UserFacingError(
        `${LOCATION_SET_VIEWS.find((x) => x.id === v)!.label}: ${p.prepared.reasons[0]}`,
      );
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
  const started: LocationSetViewId[] = [];
  const waiting: LocationSetViewId[] = [];
  let mainAttempt: string | null = null;
  let held = false;
  for (const p of prepared) {
    if (!p.prepared.ok) continue;
    if (held) {
      waiting.push(p.view);
      continue;
    }
    try {
      const created = await generation.createSubjectImageAttempt(p.prepared.input);
      started.push(p.view);
      if (p.view === "main") mainAttempt = created.attempt.id;
    } catch (err) {
      if (!isGenerationSubmitError(err)) throw err;
      if (err.code === "project_busy" || err.code === "throttled") {
        held = true;
        waiting.push(p.view);
        continue;
      }
      throw new UserFacingError(err.message);
    }
  }
  // a view made again replaces its picture: once its new picture has started, its place in the Visual Bible is
  // emptied (the pointer only: the old picture stays among the Location's pictures, offered to use again) and the new
  // one fills it when it finishes
  const slots = locationSetSlots(location);
  const again = started.filter((v) => slots[v]);
  if (again.length) {
    const bible = locationBibleOf(location);
    await (
      await getRepo()
    ).upsert(data.project.id, "locations", {
      ...location,
      visualBible: {
        ...bible,
        canonicalAssetId: again.includes("main") ? null : (bible.canonicalAssetId ?? null),
        entries: bible.entries.filter(
          (e) =>
            !again.some(
              (v) =>
                v !== "main" &&
                slots[v] === e.assetId &&
                (v === "variant" ? e.role === "variant" : e.role === "establishing"),
            ),
        ),
      },
    });
  }
  const later = mainFirst ? views.filter((v) => v !== "main") : [];
  if (started.length) revalidatePath(`/projects/${slug}`, "layout");
  return {
    ok: true,
    started,
    waiting: [...waiting, ...later],
    ...(mainFirst && mainAttempt ? { afterMain: mainAttempt } : afterMain ? { afterMain } : {}),
    message:
      started.length === 0
        ? "Every slot is busy: the pictures start on their own as slots free up. Nothing is charged until each starts."
        : mainFirst && later.length
          ? `Making the main view. The other ${later.length === 1 ? "picture waits" : `${later.length} wait`} for it and ${later.length === 1 ? "is" : "are"} made from it, so every picture shows the same place.`
          : `Making ${started.length === 1 ? `the ${labelOf(started[0]!)}` : `${started.length} pictures`}.${waiting.length ? ` ${waiting.length} more wait for a free slot.` : ""}`,
  };
}

export async function makeLocationSet(form: FormData): Promise<LocationSetResult> {
  return (await runAction(() => makeLocationSet_impl(form), {
    name: "makeLocationSet",
  })) as LocationSetResult;
}

/** Stop the pictures being made for a Location's set (each in-flight one is asked to stop, like Cancel anywhere). */
async function stopLocationSet_impl(form: FormData) {
  const slug = str(form, "projectSlug");
  await requireUser();
  const data = await requireProjectFresh(slug);
  const location = data.locations.find((l) => l.id === str(form, "locationId"));
  if (!location) throw new UserFacingError("That location is not in this project.");
  const generation = await getGenerationRepo();
  let stopped = 0;
  for (const a of await locationAttempts(location.id))
    if (a.job && ACTIVE.has(a.job.status) && locationSetViewOfKey(a.job.idempotencyKey)) {
      await generation.requestCancel(a.job.id, new Date().toISOString());
      stopped++;
    }
  revalidatePath(`/projects/${slug}`, "layout");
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
 * Use a picture of this Location already made as one view of its set (the main view becomes its canonical
 * appearance). Only an empty view is filled; the picture must be this Location's own.
 */
async function chooseLocationView_impl(form: FormData) {
  const slug = str(form, "projectSlug");
  await requireUser();
  const data = await requireProjectFresh(slug);
  const location = data.locations.find((l) => l.id === str(form, "locationId") && !l.trashedAt);
  if (!location) throw new UserFacingError("That location is not in this project.");
  if (location.locked)
    throw new UserFacingError(`${location.name} is locked. Unlock it to change its pictures.`);
  const view = str(form, "view") as LocationSetViewId;
  if (!LOCATION_SET_VIEWS.some((v) => v.id === view)) throw new UserFacingError("Choose which view it is.");
  const assetId = str(form, "assetId");
  const own = await subjectImageAssetIds(data, { kind: "location", locationId: location.id });
  if (!own.has(assetId)) throw new UserFacingError("That picture is not one of this location's.");
  if (locationSetSlots(location)[view])
    throw new UserFacingError(`${location.name} already has a ${labelOf(view)}. Nothing was changed.`);
  const bible = locationBibleOf(location);
  const next =
    view === "main"
      ? { ...bible, canonicalAssetId: assetId }
      : {
          ...bible,
          entries: [
            ...bible.entries,
            view === "establishing"
              ? { assetId, role: "establishing" as const, label: "wide" }
              : view === "reverse"
                ? { assetId, role: "establishing" as const, label: REVERSE_LABEL }
                : {
                    assetId,
                    role: "variant" as const,
                    label: locationSetRequest(data, location, "variant").presetValue!,
                  },
          ],
        };
  await (await getRepo()).upsert(data.project.id, "locations", { ...location, visualBible: next });
  revalidatePath(`/projects/${slug}`, "layout");
  return { ok: true as const, message: `Used as the ${labelOf(view)}.` };
}

export async function chooseLocationView(form: FormData): Promise<ActionResult> {
  return runAction(() => chooseLocationView_impl(form), { name: "chooseLocationView" });
}
