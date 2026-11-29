import { REFERENCE_SET_VIEWS } from "./generation/reference-studio";
import type { Asset, Character, CharacterLook, IdentityRef, ProjectData, VoiceProfile } from "./schemas";

/**
 * The account's character library: a Character saved from one of the creator's projects is copied into another of
 * theirs. The copy is independent (new ids throughout, pictures copied into the target project's own storage), so
 * editing either never changes the other. The library keeps the actor generic: their part in a story (role,
 * relationships) is set per project, so a copy starts without it. What travels with a Character: the Character itself, its identity
 * references (canonical identity, angles, expressions, cutout), its Looks (an episode-specific Look becomes a
 * project-wide one, since the source's Episodes are not the target's) and its voice profiles, plus every picture or
 * sample those use. Archived pictures stay behind; nothing else of the source project (Shots, takes, checks) travels.
 */

export interface CharacterCopyPlan {
  character: Character;
  identityRefs: IdentityRef[];
  looks: CharacterLook[];
  voiceProfiles: VoiceProfile[];
  /** Each picture or sample to copy: the source asset and the new one (its object path set by the caller). */
  assets: Array<{ from: Asset; to: Asset }>;
}

const isArchivedAsset = (a: Asset) =>
  !!(a.metadata as { archived?: unknown; trashed?: unknown }).archived ||
  !!(a.metadata as { trashed?: unknown }).trashed;

/** A name the target project does not use yet: the same name, else "Name (2)", "Name (3)" … */
export function freeCharacterName(name: string, taken: ReadonlyArray<{ name: string }>): string {
  const used = new Set(taken.map((c) => c.name.trim().toLowerCase()));
  if (!used.has(name.trim().toLowerCase())) return name;
  for (let n = 2; ; n++) {
    const next = `${name} (${n})`;
    if (!used.has(next.toLowerCase())) return next;
  }
}

/**
 * Everything to write to copy `characterId` from `source` into `target`. Pure: ids come from `newId`, the time from
 * `now`; an asset's object path is left for the caller (it depends on the storage it is copied to).
 */
export function planCharacterCopy(
  source: ProjectData,
  characterId: string,
  target: ProjectData,
  newId: () => string,
  now: string,
): CharacterCopyPlan {
  const original = source.characters.find((c) => c.id === characterId);
  if (!original) throw new Error(`Character ${characterId} is not in ${source.project.title}`);
  const assetById = new Map(source.assets.map((a) => [a.id, a]));
  const copied = new Map<string, Asset>();
  const assets: CharacterCopyPlan["assets"] = [];
  /** The new id of a source asset (copied once), or null when it is missing or archived. */
  const asset = (id: string | null): string | null => {
    if (!id) return null;
    const done = copied.get(id);
    if (done) return done.id;
    const from = assetById.get(id);
    if (!from || isArchivedAsset(from)) return null;
    const metadata = { ...from.metadata, copiedFrom: { projectId: source.project.id, assetId: from.id } };
    delete (metadata as { archived?: unknown }).archived;
    const to: Asset = {
      ...from,
      id: newId(),
      projectId: target.project.id,
      objectPath: null,
      metadata,
      createdAt: now,
      updatedAt: now,
    };
    copied.set(id, to);
    assets.push({ from, to });
    return to.id;
  };

  const character: Character = {
    ...original,
    id: newId(),
    projectId: target.project.id,
    name: freeCharacterName(original.name, target.characters),
    // who they are in a story ("Lead — heiress") and to whom belongs to each project: the copy starts without it
    role: "",
    relationshipNotes: "",
    trashedAt: undefined,
    partSize: undefined,
    mergedIntoId: undefined,
    // the real Character an animated one takes its likeness from belongs to the source project: the copy keeps its
    // style and its own pictures, not the link
    likenessFromId: undefined,
    // the Actor stays linked when a Character is brought into another project (it lives in the library)
    createdAt: now,
    updatedAt: now,
  };
  const identityRefs: IdentityRef[] = source.identityRefs
    .filter((r) => r.characterId === characterId)
    .flatMap((r) => {
      const assetId = asset(r.assetId);
      // a reference whose picture stayed behind (archived) is not copied as an empty slot
      if (r.assetId && !assetId) return [];
      return [{ ...r, id: newId(), characterId: character.id, assetId, metadata: { ...r.metadata } }];
    });
  const looks: CharacterLook[] = source.looks
    .filter((l) => l.characterId === characterId)
    .map((l) => ({
      ...l,
      id: newId(),
      projectId: target.project.id,
      characterId: character.id,
      episodeId: null,
      referenceAssetIds: l.referenceAssetIds.map(asset).filter((x): x is string => !!x),
    }));
  const voiceProfiles: VoiceProfile[] = source.voiceProfiles
    .filter((v) => v.characterId === characterId)
    .map((v) => ({
      ...v,
      id: newId(),
      projectId: target.project.id,
      characterId: character.id,
      sampleAssetIds: v.sampleAssetIds.map(asset).filter((x): x is string => !!x),
    }));
  return { character, identityRefs, looks, voiceProfiles, assets };
}

// ───────────────────────── Actors ─────────────────────────

/** The most photos an Actor lends a Character (its six views are lent too, each as the view it is). */
export const ACTOR_PHOTOS_MAX = 4;

/** Which of the six views an identity reference is (front, 3/4, …), or null (a photo, an extra, an expression). */
export function viewOfRef(ref: Pick<IdentityRef, "slot" | "metadata">): string | null {
  const meta = ref.metadata as { view?: unknown; visualRole?: unknown };
  if (ref.slot === "additional") return typeof meta.view === "string" ? meta.view : null;
  if (meta.visualRole != null) return null;
  return REFERENCE_SET_VIEWS.find((v) => v.slot === ref.slot)?.id ?? null;
}

/** The view of an Actor a Character's reference was copied from (`fromActor.view`), or null. */
export function actorViewOf(ref: Pick<IdentityRef, "metadata">): string | null {
  const view = (ref.metadata as { fromActor?: { view?: unknown } }).fromActor?.view;
  return typeof view === "string" ? view : null;
}

/** A reference picture of a Character that came from the Actor playing it (`metadata.fromActor`). */
export function isFromActor(ref: Pick<IdentityRef, "metadata">): boolean {
  return (ref.metadata as { fromActor?: unknown }).fromActor != null;
}

/**
 * The references of a Character played by an Actor that are copies of the Actor's own pictures sitting in the
 * Character's OWN set (an Actor added from the library used to be copied in whole): views, photos. They are the
 * Actor's, so they are handed back as references the Actor lends (tagged with their view, unlocked, out of the
 * Character's slots), which leaves the Character's own set blank, to be made in its own style. Nothing is deleted.
 * Visual Bible roles (canonical identity, cutouts …) are left where they are.
 */
export function planActorHandBack(
  data: ProjectData,
  characterId: string,
  actor: { id: string; name: string; projectId: string },
): IdentityRef[] {
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  return data.identityRefs.flatMap((r) => {
    if (r.characterId !== characterId || !r.assetId || isFromActor(r) || isBorrowed(r)) return [];
    if ((r.metadata as { visualRole?: unknown }).visualRole != null) return [];
    const copied = (
      assets.get(r.assetId)?.metadata as { copiedFrom?: { projectId?: unknown; assetId?: unknown } }
    )?.copiedFrom;
    if (copied?.projectId !== actor.projectId || typeof copied.assetId !== "string") return [];
    const view = viewOfRef(r);
    const label = view ? (REFERENCE_SET_VIEWS.find((v) => v.id === view)?.label ?? view) : "photo";
    return [
      {
        ...r,
        slot: "additional" as const,
        label: `${actor.name} (actor): ${label}`,
        locked: false,
        metadata: {
          fromActor: { actorId: actor.id, assetId: copied.assetId, slot: r.slot, ...(view ? { view } : {}) },
        },
      },
    ];
  });
}

// ───────────────────────── New Characters from a Character's references ─────────────────────────

/** The view of another Character a reference borrows (`metadata.fromCharacter.view`), or null. */
export function borrowedViewOf(ref: Pick<IdentityRef, "metadata">): string | null {
  const view = (ref.metadata as { fromCharacter?: { view?: unknown } }).fromCharacter?.view;
  return typeof view === "string" ? view : null;
}

/** A reference a Character borrows from another Character of the story (`metadata.fromCharacter`). */
export function isBorrowed(ref: Pick<IdentityRef, "metadata">): boolean {
  return (ref.metadata as { fromCharacter?: unknown }).fromCharacter != null;
}

/** The view a reference of a Character was lent as: by another Character of the story first, else by its Actor. */
export function lentViewOf(ref: Pick<IdentityRef, "metadata">): string | null {
  return borrowedViewOf(ref) ?? actorViewOf(ref);
}

/**
 * A Character's canonical reference views: for each of the six views (in the studio's order), the stored picture in
 * its own set. Pictures it borrowed or was lent are not its own and are left out.
 */
export function canonicalViews(
  data: ProjectData,
  characterId: string,
): Array<{ view: string; label: string; assetId: string }> {
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const refs = data.identityRefs.filter(
    (r) => r.characterId === characterId && r.assetId && !isFromActor(r) && !isBorrowed(r),
  );
  return REFERENCE_SET_VIEWS.flatMap((v) => {
    const ref = refs.find((r) => {
      const a = assets.get(r.assetId!);
      return viewOfRef(r) === v.id && !!a?.objectPath && !isArchivedAsset(a);
    });
    return ref ? [{ view: v.id, label: v.label, assetId: ref.assetId! }] : [];
  });
}

/**
 * A new Character made from another's references (an animated version, say) borrows its canonical views, each as the
 * view it is, so each of its own views is made by redrawing the matching one. The pictures are the same files (same
 * project); nothing is copied, and a view it already borrows is not borrowed twice.
 */
export function planBorrowedViews(
  data: ProjectData,
  sourceId: string,
  targetId: string,
  newId: () => string,
): IdentityRef[] {
  const source = data.characters.find((c) => c.id === sourceId);
  if (!source) throw new Error(`Character ${sourceId} is not in ${data.project.title}`);
  const have = data.identityRefs.filter((r) => r.characterId === targetId);
  return canonicalViews(data, sourceId)
    .filter((v) => !have.some((r) => r.assetId === v.assetId || borrowedViewOf(r) === v.view))
    .map((v) => ({
      id: newId(),
      characterId: targetId,
      slot: "additional" as const,
      assetId: v.assetId,
      label: `${source.name}: ${v.label}`,
      metadata: { fromCharacter: { characterId: sourceId, assetId: v.assetId, view: v.view } },
      locked: false,
    }));
}

/**
 * Making an Actor from a Character of a story: who they are and how they look, without the story. A copy of the
 * Character into the library with its reference pictures only (photos and views); its Looks, voices, role and
 * relationships stay with the story.
 */
export function planActorFrom(
  source: ProjectData,
  characterId: string,
  library: ProjectData,
  newId: () => string,
  now: string,
): CharacterCopyPlan {
  const plan = planCharacterCopy(source, characterId, library, newId, now);
  const kept = new Set(plan.identityRefs.map((r) => r.assetId).filter(Boolean));
  return {
    character: {
      ...plan.character,
      role: "",
      relationshipNotes: "",
      artStyle: undefined,
      likenessFromId: undefined,
      actorId: undefined,
    },
    // the pictures an Actor lent this Character are the Actor's own already: not copied back
    identityRefs: plan.identityRefs.filter((r) => !isFromActor(r) && !isBorrowed(r)),
    looks: [],
    voiceProfiles: [],
    assets: plan.assets.filter((p) => kept.has(p.to.id)),
  };
}

/**
 * What an Actor lends a Character it plays, in the Character's own project (a generation only reads pictures of its own
 * project): copies of the Actor's six views (each marked with the view it is) and of up to four of its photos, each a
 * reference of the Character marked `fromActor`. A picture the Character already has (the same bytes, or a copy made
 * before) is not copied again, so linking twice, or linking a Character to the Actor made from it, adds nothing new.
 * Pure: ids from `newId`; object paths are left for the caller.
 */
export function planActorReferences(
  actorData: ProjectData,
  actorId: string,
  target: ProjectData,
  characterId: string,
  newId: () => string,
  now: string,
): { identityRefs: IdentityRef[]; assets: Array<{ from: Asset; to: Asset }> } {
  const actor = actorData.characters.find((c) => c.id === actorId);
  if (!actor) throw new Error(`Actor ${actorId} is not in ${actorData.project.title}`);
  const assetById = new Map(actorData.assets.map((a) => [a.id, a]));
  const have = new Set<string>();
  for (const r of target.identityRefs.filter((x) => x.characterId === characterId && x.assetId)) {
    const a = target.assets.find((x) => x.id === r.assetId);
    if (a?.checksum) have.add(`sum:${a.checksum}`);
    const from = (a?.metadata as { copiedFrom?: { assetId?: unknown } } | undefined)?.copiedFrom?.assetId;
    if (typeof from === "string") have.add(`id:${from}`);
  }
  const usable = actorData.identityRefs
    .filter((r) => r.characterId === actorId && r.assetId)
    .map((r) => ({ r, a: assetById.get(r.assetId!), view: viewOfRef(r) }))
    .filter(
      (x): x is { r: IdentityRef; a: Asset; view: string | null } =>
        !!x.a && !!x.a.objectPath && !isArchivedAsset(x.a),
    );
  // the six views, each as the view it is (a Character drawn in another style is made from them view by view), then
  // the photos (the likeness)
  const isNew = (a: Asset) => !have.has(`id:${a.id}`) && !(a.checksum && have.has(`sum:${a.checksum}`));
  const views = REFERENCE_SET_VIEWS.flatMap((v) => {
    const found = usable.find((x) => x.view === v.id);
    return found && isNew(found.a) ? [found] : [];
  });
  // only photos the Character does not have count towards the cap, so "Bring in" can top up later
  const photoCount = target.identityRefs.filter(
    (r) => r.characterId === characterId && isFromActor(r) && !actorViewOf(r),
  ).length;
  const photos = usable
    .filter((x) => x.view === null && x.a.source === "upload" && isNew(x.a))
    .slice(0, Math.max(0, ACTOR_PHOTOS_MAX - photoCount));
  const identityRefs: IdentityRef[] = [];
  const assets: Array<{ from: Asset; to: Asset }> = [];
  const seen = new Set<string>();
  for (const { r, a, view } of [...views, ...photos]) {
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    const metadata = { ...a.metadata, copiedFrom: { projectId: actorData.project.id, assetId: a.id } };
    delete (metadata as { archived?: unknown }).archived;
    const to: Asset = {
      ...a,
      id: newId(),
      projectId: target.project.id,
      objectPath: null,
      metadata,
      createdAt: now,
      updatedAt: now,
    };
    assets.push({ from: a, to });
    const label = view ? (REFERENCE_SET_VIEWS.find((v) => v.id === view)?.label ?? view) : "photo";
    identityRefs.push({
      id: newId(),
      characterId,
      slot: "additional",
      assetId: to.id,
      label: `${actor.name} (actor): ${label}`,
      metadata: { fromActor: { actorId, assetId: a.id, slot: r.slot, ...(view ? { view } : {}) } },
      locked: false,
    });
  }
  return { identityRefs, assets };
}
