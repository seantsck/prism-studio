import { lockIdentityBasis, lockLookBasis } from "./character-continuity";
import { visualRoleOf } from "./visual-bible";
import type { ShotCharacterContext, ShotContext } from "./context";
import { fingerprint } from "./hash";
import { locationViewPartIdentity } from "./location-view";
import {
  effectiveLocationReferenceIds,
  locationBibleReferences,
  shotTimeText,
} from "./location-visual-bible";
import { timelineFromContext } from "./timeline";

/**
 * Freshness / stale-asset signals.
 *
 * A shot is described by named PARTS (camera, looks, location, performance...), each reduced to a
 * deterministic content hash. Artifacts record the parts they were built from:
 *   - a storyboard frame stores the parts at approval time (storyboard_frames.approved_snapshot)
 *   - a generation attempt stores the package fingerprint (immutable)
 * Comparing stored parts to the current ones says not just THAT something is stale but WHAT changed.
 * Deliberately not event sourcing: hashes of current state, nothing more.
 */

export const FRESHNESS_PARTS = [
  "story",
  "camera",
  "blocking",
  "characters",
  "looks",
  "location",
  "props",
  "lighting",
  "action",
  "continuity",
  "constraints",
  "performance",
  "timing",
] as const;
export type FreshnessPart = (typeof FRESHNESS_PARTS)[number];
/**
 * The Shot's named-part fingerprints. The 13 FRESHNESS_PARTS are always present. `productionFrame` (Phase 2G.1) exists
 * ONLY while the Shot has a SELECTED Production Frame: it identifies that one selected frame (never the history), so
 * `overall` changes when the selection meaningfully changes and is otherwise exactly what it was before 2G.1.
 */
export type ShotParts = Record<FreshnessPart, string> & { productionFrame?: string };

/** The parts that decide what a storyboard frame must depict. */
export const VISUAL_PARTS: readonly FreshnessPart[] = [
  "camera",
  "blocking",
  "characters",
  "looks",
  "location",
  "props",
  "lighting",
  "action",
  "continuity",
];

export const PART_LABELS: Record<FreshnessPart, string> = {
  story: "Story intent",
  camera: "Camera setup",
  blocking: "Blocking",
  characters: "Character assignment",
  looks: "Character Look",
  location: "Location / set",
  props: "Props",
  lighting: "Lighting",
  action: "Action timing",
  continuity: "Continuity",
  constraints: "Constraints",
  performance: "Selected performance",
  timing: "Derived timing",
};

/** A stored selection of a Character no longer assigned (data-integrity problem) is named, never ignored. */
function withOrphans(ctx: ShotContext, entries: unknown[]): unknown[] {
  const orphans = ctx.continuityLockOrphans ?? [];
  if (orphans.length === 0) return entries;
  return [
    ...entries,
    { invalidContinuityLocks: orphans.map((o) => [o.characterId, o.continuityLockId]).sort() },
  ];
}

/** Phase 5B-I5: the Visual Bible references this Shot receives (kind + Asset), present only when there are any. */
function locationBiblePart(ctx: ShotContext): { visualBible?: Array<[string, string]> } {
  if (!ctx.location) return {};
  const refs = locationBibleReferences(ctx.location, shotTimeText(ctx));
  return refs.length ? { visualBible: refs.map((r) => [r.kind, r.assetId]) } : {};
}

function locationPart(ctx: ShotContext): Record<string, unknown> | null {
  const view = locationViewPartIdentity(ctx);
  if (!ctx.location) return view ? { view } : null;
  return {
    id: ctx.location.id,
    description: ctx.location.description,
    geography: ctx.location.geography,
    zones: ctx.location.zones,
    entrances: ctx.location.entrances,
    lighting: ctx.location.lighting,
    // 5B-I5: the references this Shot actually receives (a designated variant it does not use is left out);
    // exactly the stored list when nothing is designated
    referenceAssetIds: effectiveLocationReferenceIds(ctx.location, shotTimeText(ctx)),
    locked: ctx.location.locked,
    ...(view ? { view } : {}),
    ...locationBiblePart(ctx),
  };
}

/**
 * Phase 2G.4: one assignment's CHARACTERS-part entry. With a selected Character Continuity Lock the identity basis is
 * the Lock's frozen one (editing the live Character / IdentityRefs then changes nothing); with an invalid stored
 * selection the entry names it (and preflight blocks); with neither it is EXACTLY the pre-2G.4 entry.
 */
function characterEntry(c: ShotCharacterContext): Record<string, unknown> {
  if (c.continuityLock)
    return { assignment: c.assignment, continuityLock: lockIdentityBasis(c.continuityLock) };
  const live = {
    assignment: c.assignment,
    physicalDescription: c.character?.physicalDescription ?? null,
    // Phase 5B-I4: a Visual Bible role (canonical / cutout / expression) is part of the identity; absent = unchanged tuple
    identityRefs: c.identityRefs
      .map((r) => {
        const role = visualRoleOf(r);
        return role ? [r.slot, r.assetId, r.locked, role] : [r.slot, r.assetId, r.locked];
      })
      .sort(),
  };
  return c.continuityLockIssue
    ? { ...live, invalidContinuityLock: c.continuityLockIssue.continuityLockId }
    : live;
}

/** One assignment's LOOKS-part entry: the Lock's frozen Look basis when locked, else EXACTLY the pre-2G.4 entry. */
function lookEntry(c: ShotCharacterContext): Record<string, unknown> | null {
  if (c.continuityLock) return { continuityLock: lockLookBasis(c.continuityLock) };
  const live = c.look
    ? {
        id: c.look.id,
        wardrobe: c.look.wardrobe,
        shoes: c.look.shoes,
        jewelry: c.look.jewelry,
        hair: c.look.hair,
        makeup: c.look.makeup,
        grooming: c.look.grooming,
        bodyNotes: c.look.bodyNotes,
        accessories: c.look.accessories,
        referenceAssetIds: c.look.referenceAssetIds,
        locked: c.look.locked,
      }
    : null;
  return c.continuityLockIssue
    ? { look: live, invalidContinuityLock: c.continuityLockIssue.continuityLockId }
    : live;
}

/**
 * The Shot's PERFORMANCE part: its lines (what is said, how each is directed) and the voice take chosen for each.
 * `takes: "none"` leaves every take out: the lines as they stood before any voice was chosen, which is what a still
 * picture depends on (see `productionFrameFreshness`). With no take chosen the two are the same fingerprint.
 */
export function performanceFingerprint(ctx: ShotContext, takes: "chosen" | "none" = "chosen"): string {
  return fingerprint(
    ctx.lines.map((l) => ({
      lineId: l.line.id,
      text: l.line.originalText,
      direction: l.direction,
      take:
        takes === "chosen" && l.selectedTake
          ? {
              id: l.selectedTake.id,
              durationMs: l.selectedTake.durationMs,
              audioAssetId: l.selectedTake.audioAssetId,
              checksum: l.selectedAudioAsset?.checksum ?? null,
            }
          : null,
    })),
  );
}

export function computeShotParts(ctx: ShotContext): ShotParts {
  const { shot } = ctx;
  const timeline = timelineFromContext(ctx);
  const parts: ShotParts = {
    story: fingerprint({
      storyBeat: shot.storyBeat,
      dramaticPurpose: shot.dramaticPurpose,
      scene: [ctx.scene.slugline, ctx.scene.summary, ctx.scene.dramaticPurpose],
    }),
    camera: fingerprint(shot.composition),
    blocking: fingerprint(shot.spatial),
    // Phase 2G.4: a selected Character Continuity Lock is the assignment's identity / Look basis (see characterEntry);
    // without one each entry is exactly what it was before 2G.4, so an unlocked Shot hashes as it always did.
    characters: fingerprint(withOrphans(ctx, ctx.characters.map(characterEntry))),
    looks: fingerprint(ctx.characters.map(lookEntry)),
    // Phase 2G.3: the Shot's SELECTED Location View is part of its location intent. `view` is present only while one is
    // selected (or a stored selection is invalid), so a Shot without one hashes exactly as it did before 2G.3.
    location: fingerprint(locationPart(ctx)),
    props: fingerprint(ctx.props.map((p) => [p.id, p.name, p.description]).sort()),
    lighting: fingerprint(shot.lighting),
    // Beat ids are regenerated on every save, so they are not part of the content.
    action: fingerprint({
      beats: [...shot.action.beats].sort((a, b) => a.order - b.order).map((b) => [b.atMs, b.description]),
      beginningPose: shot.action.beginningPose,
      endingPose: shot.action.endingPose,
    }),
    continuity: fingerprint(shot.continuity),
    constraints: fingerprint({ constraints: shot.constraints, guardrails: ctx.bible.guardrails }),
    performance: performanceFingerprint(ctx),
    timing: fingerprint({
      total: timeline.totalMs,
      source: timeline.source,
      segments: timeline.segments.map((s) => [s.kind, s.startMs, s.endMs]),
    }),
  };
  // The CURRENT SELECTION only (frame identity, its image checksum and the intent it represents): unselected history is
  // never hashed, so adding a historical frame cannot change the Shot's production truth.
  const selected = ctx.selectedProductionFrame;
  if (selected)
    parts.productionFrame = fingerprint({
      frameId: selected.id,
      frameFingerprint: selected.frameFingerprint,
      assetChecksum: selected.assetChecksum,
      intentFingerprint: selected.intentFingerprint,
    });
  return parts;
}

/** The 13 named parts only (what a stored snapshot of the Shot's state records; never the selection part). */
export function stableParts(parts: ShotParts): Record<FreshnessPart, string> {
  return Object.fromEntries(FRESHNESS_PARTS.map((p) => [p, parts[p]])) as Record<FreshnessPart, string>;
}

export function visualFingerprint(parts: ShotParts): string {
  return fingerprint(VISUAL_PARTS.map((p) => [p, parts[p]]));
}

/**
 * The Shot's PRODUCTION-INPUT identity: what the Shot is, independent of how a package happens to be serialised. A
 * Shot with no selected Production Frame hashes exactly as it did before 2G.1; a selected frame adds its own part.
 * Cross-schema "has the Shot changed since attempt N?" reasoning compares THIS (`provenance.parts.overall`), never the
 * package fingerprint (which is the exact identity of one frozen package shape).
 */
export function overallFingerprint(parts: ShotParts): string {
  const named: Array<[string, string]> = FRESHNESS_PARTS.map((p) => [p, parts[p]]);
  if (parts.productionFrame) named.push(["productionFrame", parts.productionFrame]);
  return fingerprint(named);
}

export interface ApprovedSnapshot {
  parts: Partial<Record<FreshnessPart, string>>;
  durationMs: number;
}

/** What gets stored on a storyboard frame when it is approved. */
export function approvalSnapshot(ctx: ShotContext): { fingerprint: string; snapshot: ApprovedSnapshot } {
  const parts = computeShotParts(ctx);
  return {
    fingerprint: visualFingerprint(parts),
    snapshot: { parts: stableParts(parts), durationMs: timelineFromContext(ctx).totalMs },
  };
}

export type StoryboardFreshnessStatus = "none" | "fresh" | "stale" | "unknown";

export interface StoryboardFreshness {
  status: StoryboardFreshnessStatus;
  /** Visual parts that differ from the approved snapshot. */
  changedParts: FreshnessPart[];
  /** Non-visual: the performance/timing changed since approval. */
  timingChange: { fromMs: number; toMs: number } | null;
  messages: string[];
}

export function storyboardFreshness(
  ctx: ShotContext,
  approved: { approvedFingerprint: string | null; approvedSnapshot: ApprovedSnapshot | null } | null,
): StoryboardFreshness {
  if (!approved) return { status: "none", changedParts: [], timingChange: null, messages: [] };
  const current = computeShotParts(ctx);
  const snap = approved.approvedSnapshot;
  if (!snap && !approved.approvedFingerprint)
    return {
      status: "unknown",
      changedParts: [],
      timingChange: null,
      messages: ["Approved before change tracking existed; re-approve to start tracking freshness."],
    };

  let changed: FreshnessPart[] = [];
  if (snap) {
    changed = VISUAL_PARTS.filter((p) => snap.parts[p] !== undefined && snap.parts[p] !== current[p]);
  } else if (approved.approvedFingerprint !== visualFingerprint(current)) {
    changed = [...VISUAL_PARTS]; // fingerprint only: cannot say which part
  }
  const toMs = timelineFromContext(ctx).totalMs;
  const timingChange = snap && snap.durationMs !== toMs ? { fromMs: snap.durationMs, toMs } : null;

  const messages: string[] = [];
  for (const p of changed) {
    messages.push(
      p === "looks"
        ? "Character Look changed after storyboard approval."
        : p === "camera"
          ? "Storyboard frame predates the current camera setup."
          : `${PART_LABELS[p]} changed after storyboard approval.`,
    );
  }
  if (timingChange)
    messages.push(
      `Selected performance changed; derived duration changed from ${(timingChange.fromMs / 1000).toFixed(1)}s → ${(timingChange.toMs / 1000).toFixed(1)}s.`,
    );
  return {
    status: changed.length > 0 ? "stale" : "fresh",
    changedParts: changed,
    timingChange,
    messages,
  };
}
