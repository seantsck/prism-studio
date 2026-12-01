import "server-only";
import type { SubjectAttemptView } from "@/data/generation-repository";
import { isOffered } from "@/domain/generation/models/offered";
import { CHARACTER_PRESETS, preferredFormat } from "@/domain/generation/reference-studio";
import { hasStoredImage } from "@/domain/generation/subject-image";
import type { CharacterLook, ProjectData } from "@/domain/schemas";
import { prepareSubjectImage } from "@/generation/subject-submission";
import { previewUrl } from "@/lib/utils";
import { UserFacingError } from "./action-result";
import { getGenerationConfig, getRegistry } from "./generation";
import { readSubjectImageForm } from "./reference-request";
import { getRepo, requireProjectFresh } from "./repo";

/**
 * A Look's picture, made in bulk from the Looks page: the character wearing the outfit, full body ("Wardrobe
 * reference"), drawn from the character's own reference pictures and the Look's words, exactly as the Reference Studio
 * makes it with that Look selected. One finished picture becomes the Look's picture when the Look has none.
 */

const ACTIVE = new Set(["queued", "submitting", "submitted", "processing", "ingesting"]);
/** What a Look's picture is made as (src/domain/generation/subject-image.ts). */
const INTENT = "outfit_variant";

/** The key every Look picture made here is submitted with: `lookpic-<batch>-<look id>` (the batch has no dash). */
export const LOOK_PICTURE_KEY = "lookpic-";
export const lookPictureKey = (batch: string, lookId: string) =>
  `${LOOK_PICTURE_KEY}${batch.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16)}-${lookId}`;
/** The Look a key was submitted for, or null when it is not a Look picture's key. */
export function lookOfKey(key: string | null | undefined): string | null {
  const m = /^lookpic-[a-zA-Z0-9]+-(.+)$/.exec(key ?? "");
  return m ? m[1]! : null;
}

/** Whether the character has a picture of their own to be drawn from (without one, a Look picture is a stranger). */
export const hasOwnPicture = (data: ProjectData, characterId: string) => {
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  return data.identityRefs.some(
    (r) => r.characterId === characterId && r.assetId && hasStoredImage(assets.get(r.assetId)),
  );
};

/** The prepared submission for one Look's picture, priced as it would be made now. */
export async function prepareLookPicture(
  data: ProjectData,
  look: CharacterLook,
  userId: string | null,
  key: string,
  model: string,
) {
  const [provider = "", modelId = ""] = model.split("/");
  const registry = getRegistry();
  const m = registry.model(provider, modelId);
  if (!m || !isOffered(provider, modelId)) throw new UserFacingError("Choose an engine for the pictures.");
  const f = new FormData();
  f.set("subjectKind", "character");
  f.set("subjectId", look.characterId);
  f.set("intent", INTENT);
  f.set("lookId", look.id);
  f.set("model", model);
  // a tall picture (the whole outfit must fit, head to shoes)
  const ratio = preferredFormat(
    CHARACTER_PRESETS.find((p) => p.intent === INTENT)?.ratios ?? ["2:3", "3:4", "9:16", "1:1"],
    m.capabilities.image?.aspectRatios ?? [],
  );
  if (ratio) f.set("aspectRatio", ratio);
  const req = await readSubjectImageForm(f, data, { startInlineWorker: false });
  const prepared = prepareSubjectImage({
    data,
    input: { subject: req.subject, direction: req.direction, sourceAssetIds: req.sourceAssetIds },
    registry,
    provider: req.provider,
    modelId: req.modelId,
    aspectRatio: req.aspectRatio,
    userId,
    idempotencyKey: key,
    config: getGenerationConfig(),
    edit: req.edit,
    options: req.options,
  });
  return { prepared, paid: registry.billsMoney(m) };
}

/** Each Look's price with each engine (dollars; null when it cannot be made with it, see `problems`). */
export async function quoteLookPictures(
  data: ProjectData,
  looks: readonly CharacterLook[],
  engines: ReadonlyArray<{ value: string; paid: boolean }>,
) {
  const prices: Record<string, Record<string, number | null>> = {};
  const problems: Record<string, Record<string, string>> = {};
  for (const e of engines) {
    prices[e.value] = {};
    problems[e.value] = {};
    for (const look of looks) {
      try {
        const { prepared } = await prepareLookPicture(data, look, null, "quote-only", e.value);
        if (prepared.ok) prices[e.value]![look.id] = e.paid ? (prepared.estimate.amount ?? null) : 0;
        else {
          prices[e.value]![look.id] = null;
          problems[e.value]![look.id] = prepared.reasons[0] ?? "This picture cannot be made right now.";
        }
      } catch (err) {
        prices[e.value]![look.id] = null;
        problems[e.value]![look.id] =
          err instanceof UserFacingError ? err.message : "This picture cannot be priced right now.";
      }
    }
  }
  return { prices, problems };
}

export interface LookPictureState {
  id: string;
  name: string;
  locked: boolean;
  /** its picture: the Look's own, or the newest finished one made here waiting to become it */
  picture: { url: string | null; assetId: string } | null;
  /** being made now */
  making: {
    status: string;
    startedAt: string | null;
    createdAt: string;
    engine: string;
    retrying: string | null;
  } | null;
  /** the newest try failed (and it has no picture) */
  failed: string | null;
}

const primaryOf = (a: SubjectAttemptView) =>
  (a.outputs.find((o) => o.output.role === "primary") ?? a.outputs[0])?.asset.id ?? "";

/** The tries at a Look's picture made here, newest first. */
const triesOf = (look: CharacterLook, attempts: readonly SubjectAttemptView[]) =>
  attempts
    .filter((a) => lookOfKey(a.job?.idempotencyKey) === look.id)
    .sort((a, b) => b.attempt.createdAt.localeCompare(a.attempt.createdAt));

/** Where a Look's picture stands (from its character's attempts and its own references). */
export function lookPictureState(
  data: ProjectData,
  look: CharacterLook,
  attempts: readonly SubjectAttemptView[],
): LookPictureState {
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const mine = triesOf(look, attempts);
  const active = mine.find((a) => a.job && ACTIVE.has(a.job.status));
  const made = mine.find((a) => a.attempt.status === "succeeded" && a.attempt.reviewStatus !== "rejected");
  const own = look.referenceAssetIds.map((id) => assets.get(id)).find((a) => hasStoredImage(a));
  const madeAsset = made ? assets.get(primaryOf(made)) : undefined;
  const pic = own ?? (hasStoredImage(madeAsset) ? madeAsset : undefined);
  const newest = mine[0];
  return {
    id: look.id,
    name: look.name,
    locked: look.locked,
    picture: pic ? { url: previewUrl(pic) ?? null, assetId: pic.id } : null,
    making: active
      ? {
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
}

/** Whether a picture of this Look is being made here now. */
export const lookPictureInFlight = (look: CharacterLook, attempts: readonly SubjectAttemptView[]) =>
  triesOf(look, attempts).some((a) => a.job && ACTIVE.has(a.job.status));

/**
 * A finished picture made here becomes its Look's picture when the Look has none (a picture already there is never
 * replaced, and a locked Look is left alone). The Look is read again just before it is written, so an edit made to its
 * words meanwhile is kept. Returns the Looks filled.
 */
export async function autoAddLookPictures(
  slug: string,
  data: ProjectData,
  attemptsOf: ReadonlyMap<string, readonly SubjectAttemptView[]>,
): Promise<string[]> {
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const todo: Array<{ lookId: string; assetId: string }> = [];
  for (const look of data.looks) {
    if (look.locked || look.referenceAssetIds.some((id) => hasStoredImage(assets.get(id)))) continue;
    const made = triesOf(look, attemptsOf.get(look.characterId) ?? []).find(
      (a) => a.attempt.status === "succeeded" && a.attempt.reviewStatus !== "rejected",
    );
    const assetId = made ? primaryOf(made) : "";
    if (assetId && hasStoredImage(assets.get(assetId))) todo.push({ lookId: look.id, assetId });
  }
  if (todo.length === 0) return [];
  const fresh = await requireProjectFresh(slug);
  const stored = new Map(fresh.assets.map((a) => [a.id, a]));
  const repo = await getRepo();
  const filled: string[] = [];
  for (const t of todo) {
    const look = fresh.looks.find((l) => l.id === t.lookId);
    if (!look || look.locked) continue;
    if (look.referenceAssetIds.some((id) => hasStoredImage(stored.get(id)))) continue;
    // first: a Look's first picture is the one sent with its Shots
    await repo.upsert(fresh.project.id, "looks", {
      ...look,
      referenceAssetIds: [t.assetId, ...look.referenceAssetIds.filter((id) => id !== t.assetId)],
    });
    filled.push(look.id);
  }
  return filled;
}
