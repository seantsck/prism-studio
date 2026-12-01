import "server-only";
import type { SubjectAttemptView } from "@/data/generation-repository";
import { neededCharacterViews } from "@/domain/character-set";
import { partSizeOf } from "@/domain/character-ai";
import { REFERENCE_SET_VIEWS, referenceSetViewOf } from "@/domain/generation/reference-studio";
import { hasStoredImage } from "@/domain/generation/subject-image";
import type { Character, ProjectData } from "@/domain/schemas";
import { previewUrl } from "@/lib/utils";
import { viewSlots } from "./auto-add-views";

const ACTIVE = new Set(["queued", "submitting", "submitted", "processing", "ingesting"]);

/** One reference view of a Character, as the all-characters step shows it. */
export interface CharacterViewState {
  id: string;
  label: string;
  /** its part needs it (src/domain/character-set.ts) */
  needed: boolean;
  /** the picture in its view slot, or the newest finished take of it waiting to go there */
  picture: { url: string | null; assetId: string } | null;
  /** being made now */
  making: {
    status: string;
    startedAt: string | null;
    createdAt: string;
    engine: string;
    retrying: string | null;
  } | null;
  /** the newest try failed (and nothing is there yet) */
  failed: string | null;
}

const primaryOf = (a: SubjectAttemptView) =>
  (a.outputs.find((o) => o.output.role === "primary") ?? a.outputs[0])?.asset.id ?? "";

/** Where each reference view of a Character stands: in its set, made, being made, or still to make. */
export function characterViewsState(
  data: ProjectData,
  character: Character,
  attempts: readonly SubjectAttemptView[],
): CharacterViewState[] {
  const needed = new Set<string>(neededCharacterViews(partSizeOf(character)));
  const slots = viewSlots(data, character.id);
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  return REFERENCE_SET_VIEWS.map((v) => {
    const mine = attempts
      .filter((a) => referenceSetViewOf((a.attempt.modelSettings as { intent?: string }).intent) === v.id)
      .sort((a, b) => b.attempt.createdAt.localeCompare(a.attempt.createdAt));
    const active = mine.find((a) => a.job && ACTIVE.has(a.job.status));
    const made = mine.find((a) => a.attempt.status === "succeeded" && a.attempt.reviewStatus !== "rejected");
    const madeAsset = made ? assets.get(primaryOf(made)) : undefined;
    const slot = slots[v.id]?.asset;
    const pic = slot ?? (hasStoredImage(madeAsset) ? madeAsset : undefined);
    const newest = mine[0];
    return {
      id: v.id,
      label: v.label,
      needed: needed.has(v.id),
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
  });
}
