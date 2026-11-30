import "server-only";
import type { SubjectAttemptView } from "@/data/generation-repository";
import { REFERENCE_PLAN_MODEL } from "@/domain/generation/reference-plan";
import { offersTestModels, preferredFormat } from "@/domain/generation/reference-studio";
import { isOffered } from "@/domain/generation/models/offered";
import {
  hasStoredImage,
  SUBJECT_IMAGE_INTENT_LABEL,
  type LocationImageIntent,
} from "@/domain/generation/subject-image";
import { isArchived } from "@/domain/archive";
import { isTrashed } from "@/domain/trash";
import {
  LOCATION_SET_VIEWS,
  locationSetRequest,
  locationSetSlots,
  locationSetViewOfKey,
  REVERSE_LABEL,
  type LocationSetViewId,
} from "@/domain/location-set";
import { locationBibleOf } from "@/domain/location-visual-bible";
import type { Location, ProjectData } from "@/domain/schemas";
import { prepareSubjectImage } from "@/generation/subject-submission";
import { previewUrl } from "@/lib/utils";
import { UserFacingError } from "./action-result";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";
import { readSubjectImageForm } from "./reference-request";
import { getRepo } from "./repo";

/** Prism's suggested engine for a Location's pictures (the same as for Characters' views). */
export const SUGGESTED_LOCATION_MODEL = `${REFERENCE_PLAN_MODEL.provider}/${REFERENCE_PLAN_MODEL.modelId}`;
const WIDE = ["16:9", "3:2", "4:3", "1:1"];
const ACTIVE = new Set(["queued", "submitting", "submitted", "processing", "ingesting"]);

/** The engines a Location's pictures can be made with, as "provider/modelId" (test patterns only where offered). */
export function locationSetEngines() {
  const registry = getRegistry();
  const image = registry
    .models()
    .filter(
      (m) =>
        m.capabilities.image &&
        m.capabilities.modalities.includes("text_to_image") &&
        isOffered(m.provider, m.modelId) &&
        registry.availabilityOf(m).available,
    );
  const tests = offersTestModels(
    image.map((m) => ({ test: m.kind === "mock", available: true })),
    getGenerationConfig().mock.showBesideRealModels === true,
  );
  return image
    .filter((m) => m.kind !== "mock" || tests)
    .map((m) => ({
      value: `${m.provider}/${m.modelId}`,
      label: m.displayName,
      paid: registry.billsMoney(m),
      test: m.kind === "mock",
    }));
}

/** The Location's own uploaded photos (sent with its main view when there is no main picture yet). */
function photosOf(data: ProjectData, location: Location): string[] {
  return location.referenceAssetIds.filter((id) => {
    const a = data.assets.find((x) => x.id === id);
    return hasStoredImage(a) && a.source === "upload";
  });
}

/**
 * The submission for one view, priced as it would be made now. The main view starts from the place's own photos (or
 * its words alone); every other view starts from the main picture (`fromMain`, else the canonical one), so it is the
 * same place.
 */
export async function prepareLocationSetView(
  data: ProjectData,
  location: Location,
  view: LocationSetViewId,
  userId: string | null,
  key: string,
  model: string,
  fromMain: string | null = null,
) {
  const [provider = "", modelId = ""] = model.split("/");
  const registry = getRegistry();
  const m = registry.model(provider, modelId);
  if (!m || !isOffered(provider, modelId)) throw new UserFacingError("Choose an engine for the pictures.");
  const req = locationSetRequest(data, location, view);
  const main = fromMain ?? locationBibleOf(location).canonicalAssetId ?? null;
  const start = view === "main" ? photosOf(data, location) : main ? [main] : photosOf(data, location);
  const f = new FormData();
  f.set("subjectKind", "location");
  f.set("subjectId", location.id);
  f.set("intent", req.intent);
  f.set("model", model);
  f.set("sources", "chosen");
  if (req.direction) f.set("direction", req.direction);
  if (req.presetValue) f.set("presetValue", req.presetValue);
  for (const id of start) f.append("startAssetId", id);
  const ratio = preferredFormat(WIDE, m.capabilities.image?.aspectRatios ?? []);
  if (ratio) f.set("aspectRatio", ratio);
  const parsed = await readSubjectImageForm(f, data, { startInlineWorker: false });
  const prepared = prepareSubjectImage({
    data,
    input: { subject: parsed.subject, direction: parsed.direction, sourceAssetIds: parsed.sourceAssetIds },
    registry,
    provider,
    modelId,
    aspectRatio: parsed.aspectRatio,
    userId,
    idempotencyKey: key,
    config: getGenerationConfig(),
    options: parsed.options,
    composer: parsed.composer,
  });
  return { prepared, paid: registry.billsMoney(m), startsFromMain: view !== "main" && start.length > 0 };
}

/** Each view's price with each engine (dollars; null when it cannot be priced), for the views not made yet. */
export async function quoteLocationSet(data: ProjectData, location: Location) {
  const engines = locationSetEngines();
  const prices: Record<string, Record<string, number | null>> = {};
  const problems: Record<string, Record<string, string>> = {};
  for (const e of engines) {
    prices[e.value] = {};
    problems[e.value] = {};
    for (const v of LOCATION_SET_VIEWS) {
      try {
        const { prepared } = await prepareLocationSetView(data, location, v.id, null, "quote-only", e.value);
        if (prepared.ok) prices[e.value]![v.id] = e.paid ? (prepared.estimate.amount ?? null) : 0;
        else {
          prices[e.value]![v.id] = null;
          problems[e.value]![v.id] = prepared.reasons[0] ?? "This view cannot be made right now.";
        }
      } catch (err) {
        prices[e.value]![v.id] = null;
        problems[e.value]![v.id] =
          err instanceof UserFacingError ? err.message : "This view cannot be priced right now.";
      }
    }
  }
  return { engines, prices, problems };
}

export interface LocationSetViewState {
  id: LocationSetViewId;
  label: string;
  hint: string;
  /** the picture in the Visual Bible for this view, or the newest finished one waiting to go there */
  picture: { url: string | null; assetId: string } | null;
  /** being made now */
  making: {
    attemptId: string;
    jobId: string | null;
    status: string;
    startedAt: string | null;
    createdAt: string;
    engine: string;
    retrying: string | null;
  } | null;
  /** the newest try failed (and nothing is there yet) */
  failed: string | null;
}

/** Where each view of a Location's set stands (from its attempts made from the set and its Visual Bible). */
export function locationSetState(
  data: ProjectData,
  location: Location,
  attempts: readonly SubjectAttemptView[],
): LocationSetViewState[] {
  const slots = locationSetSlots(location);
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  return LOCATION_SET_VIEWS.map((v) => {
    const mine = attempts
      .filter((a) => locationSetViewOfKey(a.job?.idempotencyKey) === v.id)
      .sort((a, b) => b.attempt.createdAt.localeCompare(a.attempt.createdAt));
    const active = mine.find((a) => a.job && ACTIVE.has(a.job.status));
    const newest = mine[0];
    const slot = slots[v.id] ? assets.get(slots[v.id]!) : undefined;
    const made = mine.find((a) => a.attempt.status === "succeeded");
    const madeAsset = made
      ? assets.get((made.outputs.find((o) => o.output.role === "primary") ?? made.outputs[0])?.asset.id ?? "")
      : undefined;
    const pic = hasStoredImage(slot) ? slot : hasStoredImage(madeAsset) ? madeAsset : undefined;
    return {
      id: v.id,
      label: v.label,
      hint: v.hint,
      picture: pic ? { url: previewUrl(pic) ?? null, assetId: pic.id } : null,
      making: active
        ? {
            attemptId: active.attempt.id,
            jobId: active.job?.id ?? null,
            status: active.job?.status ?? active.attempt.status,
            startedAt: active.job?.startedAt ?? active.job?.submittedAt ?? null,
            createdAt: active.attempt.createdAt,
            engine: `${active.attempt.provider}/${active.attempt.model}`,
            retrying:
              active.job?.status === "queued" && active.job.lastErrorMessage
                ? active.job.lastErrorMessage
                : null,
          }
        : null,
      failed:
        !pic && !active && newest && newest.attempt.status === "failed"
          ? newest.job?.lastErrorMessage || "This picture could not be made."
          : null,
    };
  });
}

/**
 * Every view made from the set goes into the Location's Visual Bible when its place there is empty: the main view as
 * its canonical appearance, the others as designated views. A picture already there is never replaced, and a locked
 * Location is left alone. Returns the views filled.
 */
export async function autoAddLocationSet(
  data: ProjectData,
  location: Location,
  attempts: readonly SubjectAttemptView[],
): Promise<LocationSetViewId[]> {
  if (location.locked) return [];
  const slots = locationSetSlots(location);
  const bible = locationBibleOf(location);
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  let canonicalAssetId = bible.canonicalAssetId ?? null;
  const entries = [...bible.entries];
  const filled: LocationSetViewId[] = [];
  for (const v of LOCATION_SET_VIEWS) {
    if (slots[v.id]) continue;
    // a view being made (again) waits for its new picture: an older one is not put back in the meantime
    if (
      attempts.some(
        (a) => a.job && ACTIVE.has(a.job.status) && locationSetViewOfKey(a.job.idempotencyKey) === v.id,
      )
    )
      continue;
    const made = attempts
      .filter((a) => locationSetViewOfKey(a.job?.idempotencyKey) === v.id && a.attempt.status === "succeeded")
      .sort((a, b) => b.attempt.createdAt.localeCompare(a.attempt.createdAt))[0];
    const assetId = made
      ? (made.outputs.find((o) => o.output.role === "primary") ?? made.outputs[0])?.asset.id
      : "";
    if (!assetId || !hasStoredImage(assets.get(assetId))) continue;
    if (v.id === "main") canonicalAssetId = assetId;
    else
      entries.push(
        v.id === "establishing"
          ? { assetId, role: "establishing", label: "wide" }
          : v.id === "reverse"
            ? { assetId, role: "establishing", label: REVERSE_LABEL }
            : { assetId, role: "variant", label: locationSetRequest(data, location, "variant").presetValue! },
      );
    filled.push(v.id);
  }
  if (filled.length)
    await (
      await getRepo()
    ).upsert(data.project.id, "locations", {
      ...location,
      visualBible: { ...bible, canonicalAssetId, entries },
    });
  return filled;
}

/** The attempts of a Location (its own image generations). */
export async function locationAttempts(locationId: string) {
  return (await getGenerationRepo({ startInlineWorker: false })).listSubjectImageAttempts({
    kind: "location",
    locationId,
  });
}

/**
 * Pictures of this Location already made (in the Reference Studio or anywhere else) that no view of its set holds:
 * any of them can become one of its views, so a place started by hand is finished in bulk from its own picture.
 * Newest first; rejected, archived and trashed pictures are not offered.
 */
export function locationPicturesMade(
  data: ProjectData,
  location: Location,
  attempts: readonly SubjectAttemptView[],
): Array<{ assetId: string; url: string | null; what: string }> {
  const used = new Set(Object.values(locationSetSlots(location)).filter(Boolean));
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const out: Array<{ assetId: string; url: string | null; what: string }> = [];
  for (const a of [...attempts].sort((x, y) => y.attempt.createdAt.localeCompare(x.attempt.createdAt))) {
    if (a.attempt.status !== "succeeded" || a.attempt.reviewStatus === "rejected") continue;
    const id = (a.outputs.find((o) => o.output.role === "primary") ?? a.outputs[0])?.asset.id;
    const asset = id ? assets.get(id) : undefined;
    if (!asset || !hasStoredImage(asset) || used.has(asset.id) || out.some((x) => x.assetId === asset.id))
      continue;
    if (isArchived(asset) || isTrashed(asset)) continue;
    const intent = (a.attempt.modelSettings as { intent?: string }).intent ?? "";
    out.push({
      assetId: asset.id,
      url: previewUrl(asset) ?? null,
      what: SUBJECT_IMAGE_INTENT_LABEL[intent as LocationImageIntent] ?? "Picture",
    });
    if (out.length >= 8) break;
  }
  return out;
}
