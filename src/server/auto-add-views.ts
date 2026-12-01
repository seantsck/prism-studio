import "server-only";
import { createHash } from "node:crypto";
import { REFERENCE_SET_VIEWS, referenceSetViewOf } from "@/domain/generation/reference-studio";
import { hasStoredImage } from "@/domain/generation/subject-image";
import type { Asset, IdentityRef, ProjectData } from "@/domain/schemas";
import { visualRoleOf } from "@/domain/visual-bible";
import { getGenerationRepo } from "./generation";
import { referenceStudioState } from "./reference-studio";
import { getRepo } from "./repo";

/**
 * Each reference view made in "4. Six views" was asked for as that view (front, 3/4, left profile …), so when one
 * finishes it goes straight into the reference set: the creator does not have to add it. A take made in the Reference
 * Studio is not added by itself (the creator uses it there, or rejects it). Only an EMPTY view slot is filled (a picture already in
 * a view is never replaced here, locked or not; a newer take is offered beside it instead), and a rejected or archived
 * take is never used. The front view is always the canonical identity, so filling it sets the
 * canonical too.
 */

/** The reference set slot each view is kept in, and the picture it holds (undefined: empty). */
export function viewSlots(data: ProjectData, characterId: string) {
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const out: Record<string, { ref: IdentityRef | undefined; asset: Asset | undefined }> = {};
  for (const v of REFERENCE_SET_VIEWS) {
    const ref = data.identityRefs.find(
      (r) =>
        r.characterId === characterId &&
        (v.slot === "additional"
          ? r.slot === "additional" && (r.metadata as { view?: unknown }).view === v.id
          : r.slot === v.slot && visualRoleOf(r) === null),
    );
    const asset = ref?.assetId ? assets.get(ref.assetId) : undefined;
    out[v.id] = { ref, asset: hasStoredImage(asset) ? asset : undefined };
  }
  return out;
}

const FINISHED = "succeeded";
const UNIQUE_VIOLATION = "23505";

/**
 * The id of a reference this file adds by itself: always the same for the same Character and place (a view, or the
 * canonical identity). A page fills empty places as it renders, and two renders can run at once (the page re-reading
 * itself while an action re-renders it): with a random id both would insert their own row for the same slot, and the
 * database refuses the second (one picture per slot), which failed the page. With the same id the second write finds
 * the first.
 */
function autoRefId(characterId: string, place: string): string {
  const h = createHash("sha1").update(`prism-studio:auto-ref:${characterId}:${place}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
/** The key every view made in "4. Six views" is submitted with (src/server/reference-view-actions.ts). */
export const VIEWS_KEY_PREFIX = "views-";

/** Fills every empty view slot whose view has a finished take. Returns the views filled. */
export async function autoAddMadeViews(data: ProjectData, characterId: string): Promise<string[]> {
  const pictures = await referenceStudioState(data, `character:${characterId}`);
  // only the views made from the Character page as views; a take made in the Reference Studio is the creator's to use
  const attempts = await (
    await getGenerationRepo({ startInlineWorker: false })
  ).listSubjectImageAttempts({ kind: "character", characterId });
  const fromViews = new Set(
    attempts.filter((v) => v.job?.idempotencyKey.startsWith(VIEWS_KEY_PREFIX)).map((v) => v.attempt.id),
  );
  const slots = viewSlots(data, characterId);
  const newest: Record<string, { assetId: string; attemptId: string; at: string }> = {};
  for (const t of pictures.takes) {
    const view = referenceSetViewOf(t.settings.intent);
    if (!view || !fromViews.has(t.attemptId) || t.status !== FINISHED || t.rejected || !t.asset) continue;
    if (newest[view] && newest[view]!.at >= t.createdAt) continue;
    newest[view] = { assetId: t.asset.id, attemptId: t.attemptId, at: t.createdAt };
  }
  const repo = await getRepo();
  const filled: string[] = [];
  const canonicalRef = data.identityRefs.find(
    (r) => r.characterId === characterId && visualRoleOf(r) === "canonical",
  );
  for (const v of REFERENCE_SET_VIEWS) {
    const take = newest[v.id];
    const slot = slots[v.id]!;
    if (!take || slot.asset) continue;
    try {
      await repo.upsert(data.project.id, "identityRefs", {
        id: slot.ref?.id ?? autoRefId(characterId, v.id),
        characterId,
        slot: v.slot,
        assetId: take.assetId,
        label: v.label,
        metadata: {
          ...(v.slot === "additional" ? { view: v.id } : {}),
          source: "generated",
          attemptId: take.attemptId,
          addedBy: "auto",
        },
        locked: false,
      });
    } catch (err) {
      // the slot was filled a moment ago by something else (the creator, another request): it is not empty any more,
      // so there is nothing to add here
      if ((err as { code?: string }).code !== UNIQUE_VIOLATION) throw err;
      continue;
    }
    filled.push(v.id);
    if (v.canonical && !canonicalRef?.locked) {
      const ref: IdentityRef = {
        id: canonicalRef?.id ?? autoRefId(characterId, "canonical"),
        characterId,
        slot: "additional",
        assetId: take.assetId,
        label: "Canonical identity",
        metadata: { visualRole: "canonical", source: "visual_bible" },
        locked: false,
      };
      await repo.upsert(data.project.id, "identityRefs", ref);
    }
  }
  return filled;
}

/**
 * The front view is always the canonical identity (the owner's rule, 2026-11-23). Where the two differ (pictures set
 * before the rule, or a front picture uploaded into its slot), the canonical is brought in line with the front view,
 * unless the canonical is locked. Returns true when it changed.
 */
export async function syncCanonicalToFront(data: ProjectData, characterId: string): Promise<boolean> {
  const front = viewSlots(data, characterId).front;
  if (!front?.asset) return false;
  const canonicalRef = data.identityRefs.find(
    (r) => r.characterId === characterId && visualRoleOf(r) === "canonical",
  );
  if (canonicalRef?.assetId === front.asset.id || canonicalRef?.locked) return false;
  await (
    await getRepo()
  ).upsert(data.project.id, "identityRefs", {
    id: canonicalRef?.id ?? autoRefId(characterId, "canonical"),
    characterId,
    slot: "additional",
    assetId: front.asset.id,
    label: "Canonical identity",
    metadata: { visualRole: "canonical", source: "visual_bible" },
    locked: false,
  });
  return true;
}
