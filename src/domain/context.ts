import {
  liveAppearance,
  lockedAppearance,
  orphanContinuitySelections,
  resolveAssignmentContinuity,
  type CharacterContinuityLock,
  type ContinuityLockSelectionIssue,
  type ResolvedCharacterAppearance,
} from "./character-continuity";
import { computeShotDuration, selectedTake, type ShotDuration } from "./duration";
import { castArtStyle } from "./episode-prep";
import {
  resolveShotLocationViews,
  type LocationView,
  type LocationViewSelectionIssue,
} from "./location-view";
import type { ProductionFrame } from "./production-frame";
import type { SpatialReference } from "./previs/spatial";
import type {
  ActionBlock,
  Asset,
  Character,
  CharacterLook,
  DialogueLine,
  Episode,
  IdentityRef,
  Location,
  PerformanceDirection,
  PerformanceTake,
  Project,
  ProjectBible,
  ProjectData,
  Prop,
  Scene,
  Shot,
  ShotCharacter,
  StoryboardFrame,
  VoiceProfile,
} from "./schemas";

export interface ShotCharacterContext {
  assignment: ShotCharacter;
  character: Character | null;
  look: CharacterLook | null;
  identityRefs: IdentityRef[];
  voiceProfiles: VoiceProfile[];
  /**
   * Phase 2G.4: every Character Continuity Lock of this Character (newest first), the ONE selected for this assignment
   * (null when none is selected AND when the stored selection does not match the assignment's Character / Look /
   * project; the latter is `continuityLockIssue`, a data-integrity problem that blocks generation, never a silent
   * fallback), and the AUTHORITATIVE appearance: from the selected Lock, else from the live Character / IdentityRefs /
   * Look exactly as before 2G.4. `character`, `look` and `identityRefs` stay the editable source library.
   */
  continuityLocks: CharacterContinuityLock[];
  continuityLock: CharacterContinuityLock | null;
  continuityLockIssue: ContinuityLockSelectionIssue | null;
  appearance: ResolvedCharacterAppearance;
}

export interface ShotLineContext {
  line: DialogueLine;
  character: Character | null;
  direction: PerformanceDirection | null;
  takes: PerformanceTake[];
  selectedTake: PerformanceTake | null;
  selectedAudioAsset: Asset | null;
}

/** Everything the domain services need to reason about one shot. Pure data, built from ProjectData. */
export interface ShotContext {
  project: Project;
  bible: ProjectBible;
  episode: Episode;
  scene: Scene;
  shot: Shot;
  previousShot: Shot | null;
  nextShot: Shot | null;
  isFirstInEpisode: boolean;
  location: Location | null;
  characters: ShotCharacterContext[];
  props: Prop[];
  lines: ShotLineContext[];
  frames: StoryboardFrame[];
  approvedFrame: StoryboardFrame | null;
  /**
   * Phase 2G.1: this Shot's immutable Production Frame history (newest version first) and its ONE canonical selection
   * (null when none is selected). Resolved from ProjectData alone: no 3D set, GPU or previs repository involved.
   * Freshness is `productionFrameFreshness(ctx, ctx.selectedProductionFrame)` (domain/production-frame.ts).
   */
  productionFrames: ProductionFrame[];
  selectedProductionFrame: ProductionFrame | null;
  /**
   * Phase 2G.3: the immutable canonical views of the Shot's effective Location (newest first; empty without a
   * Location) and the ONE the Shot selected. `selectedLocationView` is null when none is selected AND when the stored
   * selection does not resolve to a view of the Shot's current Location; the latter is reported in `locationViewIssue`
   * (a data-integrity problem that blocks generation, never a silent fallback to another Location's image).
   */
  locationViews: LocationView[];
  selectedLocationView: LocationView | null;
  locationViewIssue: LocationViewSelectionIssue | null;
  /**
   * Phase 2G.4: stored Character Continuity selections of this Shot whose Character is no longer assigned to it (only
   * reachable through a data-integrity problem; blocks generation). Valid selections live on `characters[]`.
   */
  continuityLockOrphans: ContinuityLockSelectionIssue[];
  /**
   * The cast's art style (the most common one, as the creator wrote it, e.g. "hand-drawn 1990s anime"), or null when
   * the cast is not drawn. A drawn series draws EVERY Shot picture in it, including Characters with no style of their
   * own and reference images that are photographs. Optional so older hand-built contexts read as "not drawn".
   */
  castArtStyle?: string | null;
  assets: Map<string, Asset>;
  duration: ShotDuration;
  /** Script content this shot links to, resolved from shot.scriptSources / audio.dialogueLineIds. */
  sourceActions: ActionBlock[];
  sourceDialogue: DialogueLine[];
  /** Frozen into the GenerationPackage when the Shot has a 3D set (Phase 2F). Absent = no 3D set. */
  spatial?: SpatialReference | null;
}

export function buildShotContext(data: ProjectData, shotId: string): ShotContext {
  const shot = data.shots.find((s) => s.id === shotId);
  if (!shot) throw new Error(`Shot ${shotId} not found`);
  const episode = data.episodes.find((e) => e.id === shot.episodeId);
  const scene = data.scenes.find((s) => s.id === shot.sceneId);
  if (!episode || !scene) throw new Error(`Shot ${shot.shotCode} references a missing episode or scene`);

  const episodeShots = data.shots.filter((s) => s.episodeId === shot.episodeId).sort(shotOrder(data));
  const index = episodeShots.findIndex((s) => s.id === shot.id);
  const previousShot =
    (shot.continuity.previousShotId && data.shots.find((s) => s.id === shot.continuity.previousShotId)) ||
    null;
  const assets = new Map(data.assets.map((a) => [a.id, a]));

  const characters = shot.characters.map<ShotCharacterContext>((assignment) => {
    const character = data.characters.find((c) => c.id === assignment.characterId) ?? null;
    const look = data.looks.find((l) => l.id === assignment.lookId) ?? null;
    const identityRefs = data.identityRefs.filter((r) => r.characterId === assignment.characterId);
    const continuity = resolveAssignmentContinuity(data, shot, assignment);
    return {
      assignment,
      character,
      look,
      identityRefs,
      voiceProfiles: data.voiceProfiles.filter((v) => v.characterId === assignment.characterId),
      continuityLocks: continuity.locks,
      continuityLock: continuity.selected,
      continuityLockIssue: continuity.issue,
      appearance: continuity.selected
        ? lockedAppearance(continuity.selected)
        : liveAppearance({
            character,
            look,
            identityRefs,
            hasImage: (id) => {
              const a = assets.get(id);
              return !!a && a.type === "image" && !!a.objectPath && !!a.checksum;
            },
          }),
    };
  });

  const lines = shot.audio.dialogueLineIds
    .map((lineId) => data.dialogueLines.find((l) => l.id === lineId))
    .filter((l): l is DialogueLine => Boolean(l))
    .map<ShotLineContext>((line) => {
      const takes = data.takes.filter((t) => t.dialogueLineId === line.id);
      const picked = selectedTake(takes, line.id);
      return {
        line,
        character: data.characters.find((c) => c.id === line.characterId) ?? null,
        direction: data.directions.find((d) => d.dialogueLineId === line.id) ?? null,
        takes,
        selectedTake: picked,
        selectedAudioAsset: picked?.audioAssetId ? (assets.get(picked.audioAssetId) ?? null) : null,
      };
    });

  const frames = data.frames.filter((f) => f.shotId === shot.id).sort((a, b) => b.version - a.version);
  const productionFrames = (data.productionFrames ?? [])
    .filter((f) => f.shotId === shot.id)
    .sort((a, b) => b.version - a.version);
  const selectedFrameId = data.productionFrameSelections?.find(
    (s) => s.shotId === shot.id,
  )?.productionFrameId;
  const lineTakes = lines.flatMap((l) => l.takes);
  const locationViews = resolveShotLocationViews(data, shot);

  return {
    project: data.project,
    bible: data.bible,
    episode,
    scene,
    shot,
    previousShot,
    nextShot: episodeShots[index + 1] ?? null,
    isFirstInEpisode: index === 0,
    location: data.locations.find((l) => l.id === shot.spatial.locationId) ?? null,
    characters,
    props: data.props.filter((p) => shot.propIds.includes(p.id)),
    lines,
    frames,
    approvedFrame: frames.find((f) => f.approved) ?? null,
    productionFrames,
    selectedProductionFrame: productionFrames.find((f) => f.id === selectedFrameId) ?? null,
    locationViews: locationViews.views,
    selectedLocationView: locationViews.selected,
    locationViewIssue: locationViews.issue,
    continuityLockOrphans: orphanContinuitySelections(data, shot),
    castArtStyle: castArtStyle(data),
    assets,
    duration: computeShotDuration(shot, lineTakes),
    sourceActions: shot.scriptSources.actionBlockIds
      .map((id) => data.actionBlocks.find((b) => b.id === id))
      .filter((b): b is ActionBlock => Boolean(b)),
    sourceDialogue: [...new Set([...shot.scriptSources.dialogueLineIds, ...shot.audio.dialogueLineIds])]
      .map((id) => data.dialogueLines.find((l) => l.id === id))
      .filter((l): l is DialogueLine => Boolean(l)),
    ...(data.spatialReferences?.[shot.id] ? { spatial: data.spatialReferences[shot.id] } : {}),
  };
}

/** Episode-wide shot order: scene order first, then shot order within the scene. */
export function shotOrder(data: Pick<ProjectData, "scenes">) {
  const sceneOrder = new Map(data.scenes.map((s) => [s.id, s.order]));
  return (a: Shot, b: Shot) =>
    (sceneOrder.get(a.sceneId) ?? 0) - (sceneOrder.get(b.sceneId) ?? 0) || a.order - b.order;
}
