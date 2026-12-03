"use server";

import { currentMediaChanges, isStoryOrder, storyOrderIds } from "@/domain/edit/sequence";
import { currentBackgroundsOf, sameBackgrounds } from "./episode-background";
import { currentMusicOf, sameMusic } from "./episode-music";
import { currentSoundsOf, soundOps } from "./episode-sounds";
import { revalidatePath } from "next/cache";
import {
  EDIT_REVISION_CONFLICT_MESSAGE,
  EpisodeEditError,
  type EditOp,
} from "@/data/episode-edit-repository";
import { buildShotContext } from "@/domain/context";
import { CUT_INTENT_KINDS, type CutIntentKind } from "@/domain/continuity/cut-intent";
import { CONTINUITY_CATEGORIES, type ContinuityCategory } from "@/domain/continuity/model";
import { VIDEO_SOURCE_VIOLATION_TEXT } from "@/domain/edit/eligibility";
import { computeShotParts } from "@/domain/fingerprint";
import {
  itemDurationMs,
  TITLE_PLACEMENTS,
  TITLE_STYLES,
  type TitlePlacement,
  type TitleStyle,
  type AudioPlacement,
  type EditItem,
  type EpisodeEdit,
  type SourceAudio,
  type VisualSource,
} from "@/domain/edit/model";
import { proposeEpisodeAssembly, proposePerformance, proposeShotItem } from "@/domain/edit/proposal";
import { proposalKey, proposedItemKey } from "@/domain/edit/proposal-key";
import type { ProjectData } from "@/domain/schemas";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { loadEditMediaFacts } from "./episode-edit-media";
import { getEpisodeEditRepo } from "./episode-edits";
import { getRepo, requireProjectFresh } from "./repo";

/**
 * Phase 2I.1C/2I.1D Episode Edit actions. Every write goes through the 2I.1B repository (`create` / `apply` with
 * `EditOp`s): the actions only translate the browser's request into ops; the repository re-validates every source,
 * keeps placements inside their item, locks the edit, compares the revision and bumps it exactly once. Nothing here
 * follows Best, approval, a selection or the Sequence order on its own.
 *
 * createEpisodeEdit: the browser sends the project slug, the Episode id and the proposal KEY it showed
 * (`proposalKey`, src/domain/edit/proposal-key.ts), never a source id. The server re-reads the project as the signed-in
 * user (RLS-bound; ownership), recomputes the proposal from current facts and creates it ONLY when its key equals the
 * one the user reviewed; any change to what would be persisted refuses with a stale-proposal message. A second identical
 * create (double click, two tabs) resolves to the edit that now exists: never a second edit, never a raw database error.
 *
 * Editing (2I.1D): every mutation names the edit and the item by id and carries the revision the page showed
 * (`expectedRevision`). A stale revision is refused with REVISION_CONFLICT, nothing is written, nothing is retried or
 * merged, and the page re-renders the latest edit. Source ids from the browser are only REQUESTS: the repository
 * re-checks eligibility (same Shot and project, Shot-output purpose, succeeded, the Asset one of the attempt's pictures,
 * the trim inside it). No provider call.
 */

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const now = () => new Date().toISOString();

const STALE_PROPOSAL_MESSAGE =
  "The proposed assembly changed since this page was loaded (order, approval, frames, takes or timing). Review the current proposal and create the edit again.";
const ALREADY_CREATED_MESSAGE = "This Episode's edit already exists; showing it.";
const REVISION_CONFLICT =
  "This edit changed before your update was saved. Review the latest version and try again.";
const STALE_ADD_MESSAGE =
  "What would be added for that Shot changed since this page was loaded. Review it and add it again.";

const refresh = (slug: string) => revalidatePath(`/projects/${slug}`, "layout");

async function createEpisodeEdit_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const episodeId = str(form, "episodeId");
  if (!data.episodes.some((e) => e.id === episodeId)) throw new UserFacingError("Episode not found.");
  const edits = await getEpisodeEditRepo();

  if (await edits.getForEpisode(data.project.id, episodeId)) {
    refresh(slug);
    return { ok: true, message: ALREADY_CREATED_MESSAGE };
  }
  const proposal = proposeEpisodeAssembly(data, episodeId, await loadEditMediaFacts(data, episodeId));
  if (proposalKey(proposal) !== str(form, "proposalKey")) throw new UserFacingError(STALE_PROPOSAL_MESSAGE);
  if (proposal.items.length === 0) throw new UserFacingError("This Episode has no Shots to assemble yet.");

  // each Shot's current sound goes under it from the start (none before migration 0074)
  const sounds = await currentSoundsOf(data);
  try {
    await edits.create({
      projectId: data.project.id,
      episodeId,
      editRate: proposal.editRate,
      items: proposal.items.map((i) => ({
        shotId: i.shotId,
        visual: i.visual,
        sourceAudio: i.sourceAudio,
        sound: sounds.get(i.shotId) ?? null,
        performance: i.performance,
        performanceBasis: i.performanceBasis,
      })),
      userId: (await getRepo()).currentUserId(),
      now: now(),
    });
  } catch (err) {
    if (!(err instanceof EpisodeEditError)) throw err;
    // a concurrent identical create won the one-edit-per-Episode race: resolve to the edit it created
    if (err.code === "conflict" && (await edits.getForEpisode(data.project.id, episodeId))) {
      refresh(slug);
      return { ok: true, message: ALREADY_CREATED_MESSAGE };
    }
    throw new UserFacingError(err.message);
  }
  // each scene's current music and background go under it too (none before migrations 0075 / 0076, or for silent
  // scenes)
  const music = await currentMusicOf(data, episodeId);
  const ambience = await currentBackgroundsOf(data, episodeId);
  if (music.length || ambience.length) {
    const created = await edits.getForEpisode(data.project.id, episodeId);
    if (created)
      try {
        await edits.apply({
          editId: created.id,
          projectId: data.project.id,
          expectedRevision: created.revision,
          ops: [
            ...(music.length ? [{ op: "set_music" as const, music }] : []),
            ...(ambience.length ? [{ op: "set_ambience" as const, ambience }] : []),
          ],
          userId: (await getRepo()).currentUserId(),
          now: now(),
        });
      } catch (err) {
        // the edit stands without them; "Put each scene's music / background under it" can add them
        if (!(err instanceof EpisodeEditError)) throw err;
      }
  }
  refresh(slug);
  return { ok: true, message: `Edit created: ${proposal.items.length} Shots, revision 0.` };
}

export async function createEpisodeEdit(form: FormData): Promise<ActionResult> {
  return runAction(() => createEpisodeEdit_impl(form), { name: "createEpisodeEdit" });
}

// ───────────────────────── 2I.1D editing ─────────────────────────

interface EditContext {
  data: ProjectData;
  edit: EpisodeEdit;
  form: FormData;
  /** the item the request names (refused when it is not in the edit) */
  item: () => EditItem;
}

/**
 * One editorial mutation: load the user's project and the edit, refuse a stale revision before anything else, build
 * the ops, apply them in ONE repository call, re-render. The repository is the authority for every check.
 */
async function mutate(
  form: FormData,
  build: (ctx: EditContext) => EditOp[] | Promise<EditOp[]>,
  success: string,
): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const edits = await getEpisodeEditRepo();
  const edit = await edits.get(data.project.id, str(form, "editId"));
  if (!edit) throw new UserFacingError("That edit no longer exists.");
  const expectedRevision = Number(str(form, "expectedRevision"));
  if (!Number.isSafeInteger(expectedRevision)) throw new UserFacingError("The edit revision is missing.");
  if (edit.revision !== expectedRevision) {
    refresh(slug);
    throw new UserFacingError(REVISION_CONFLICT);
  }
  const item = () => {
    const found = edit.items.find((i) => i.id === str(form, "itemId"));
    if (!found) throw new UserFacingError("That edit item no longer exists.");
    return found;
  };
  const ops = await build({ data, edit, form, item });
  try {
    await edits.apply({
      editId: edit.id,
      projectId: data.project.id,
      expectedRevision,
      ops,
      userId: (await getRepo()).currentUserId(),
      now: now(),
    });
  } catch (err) {
    if (!(err instanceof EpisodeEditError)) throw err;
    refresh(slug);
    throw new UserFacingError(
      err.message === EDIT_REVISION_CONFLICT_MESSAGE ? REVISION_CONFLICT : err.message,
    );
  }
  refresh(slug);
  return { ok: true, message: success };
}

/** A whole number of milliseconds from a seconds field ("1.25" → 1250); refused when it is not a number. */
function msField(form: FormData, key: string, label: string): number {
  const raw = str(form, key);
  const seconds = Number(raw);
  if (raw === "" || !Number.isFinite(seconds))
    throw new UserFacingError(`${label} must be a number of seconds.`);
  return Math.round(seconds * 1000);
}

/**
 * The picture the browser asks for, as a request: `video:<attemptId>:<assetId>` (the full clip by default),
 * `production_frame:<id>` / `storyboard_frame:<id>` (held for the item's current duration), or `none`.
 */
function requestedVisual(data: ProjectData, item: EditItem, raw: string): VisualSource {
  const [kind, a, b] = raw.split(":");
  const hold = itemDurationMs(item.visual);
  if (kind === "video" && a && b) {
    const asset = data.assets.find((x) => x.id === b);
    if (!asset) throw new UserFacingError(VIDEO_SOURCE_VIOLATION_TEXT.asset_not_found);
    if (asset.durationMs == null)
      throw new UserFacingError(VIDEO_SOURCE_VIOLATION_TEXT.asset_duration_unknown);
    return { kind: "video", attemptId: a, assetId: b, sourceInMs: 0, sourceOutMs: asset.durationMs };
  }
  if (kind === "production_frame" && a)
    return { kind: "production_frame", productionFrameId: a, durationMs: hold };
  if (kind === "storyboard_frame" && a)
    return { kind: "storyboard_frame", storyboardFrameId: a, durationMs: hold };
  if (kind === "none") return { kind: "none", durationMs: hold };
  throw new UserFacingError("Choose a picture source.");
}

/** The Shot's current performance / timing parts: the basis of a performance placed now. */
const basisNow = (data: ProjectData, shotId: string) => {
  const parts = computeShotParts(buildShotContext(data, shotId));
  return { performance: parts.performance, timing: parts.timing };
};

export async function setEditItemSource(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        ({ data, item }) => [
          { op: "set_visual", itemId: item().id, visual: requestedVisual(data, item(), str(form, "source")) },
        ],
        "Picture source pinned.",
      ),
    { name: "setEditItemSource" },
  );
}

export async function useEditItemReplacement(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        ({ item }) => [
          {
            op: "use_replacement",
            itemId: item().id,
            expected: { attemptId: str(form, "attemptId"), assetId: str(form, "assetId") },
          },
        ],
        "Replacement pinned.",
      ),
    { name: "useEditItemReplacement" },
  );
}

export async function trimEditItem(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        ({ item }) => [
          {
            op: "trim",
            itemId: item().id,
            sourceInMs: msField(form, "sourceIn", "Source in"),
            sourceOutMs: msField(form, "sourceOut", "Source out"),
          },
        ],
        "Trim applied.",
      ),
    { name: "trimEditItem" },
  );
}

export async function setEditItemHold(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        ({ item }) => [
          { op: "set_hold", itemId: item().id, durationMs: msField(form, "duration", "Duration") },
        ],
        "Hold duration applied.",
      ),
    { name: "setEditItemHold" },
  );
}

export async function moveEditItem(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        ({ edit, item }) => {
          const ids = edit.items.map((i) => i.id);
          const from = ids.indexOf(item().id);
          const to = str(form, "direction") === "up" ? from - 1 : from + 1;
          if (to < 0 || to >= ids.length)
            throw new UserFacingError("The item is already at that end of the edit.");
          [ids[from], ids[to]] = [ids[to]!, ids[from]!];
          return [{ op: "reorder", itemIds: ids }];
        },
        "Order changed.",
      ),
    { name: "moveEditItem" },
  );
}

export async function addShotToEdit(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        async ({ data, edit }) => {
          const shot = data.shots.find((s) => s.id === str(form, "shotId"));
          if (!shot || shot.episodeId !== edit.episodeId)
            throw new UserFacingError("That Shot is not part of this edit's Episode.");
          if (edit.items.some((i) => i.shotId === shot.id))
            throw new UserFacingError("That Shot is already in the edit.");
          const proposed = proposeShotItem(data, shot.id, await loadEditMediaFacts(data, edit.episodeId));
          if (proposedItemKey(proposed) !== str(form, "itemKey"))
            throw new UserFacingError(STALE_ADD_MESSAGE);
          const at = str(form, "position");
          const atPosition = at === "end" || at === "" ? edit.items.length : Number(at);
          return [
            {
              op: "add",
              atPosition,
              item: {
                shotId: proposed.shotId,
                visual: proposed.visual,
                sourceAudio: proposed.sourceAudio,
                performance: proposed.performance,
                performanceBasis: proposed.performanceBasis,
              },
            },
          ];
        },
        "Shot added to the edit.",
      ),
    { name: "addShotToEdit" },
  );
}

export async function removeEditItem(form: FormData): Promise<ActionResult> {
  return runAction(
    () => mutate(form, ({ item }) => [{ op: "remove", itemId: item().id }], "Item removed from the edit."),
    { name: "removeEditItem" },
  );
}

/**
 * Pins one exact take for one line of the item (the other placements are kept). The take starts where that line's
 * placement already starts, else where the Shot timeline lays the line out, and plays as much as fits in the item; the
 * repository refuses a placement that would leave the item. Choosing a take never changes the Shot's selected take.
 */
export async function pinEditItemTake(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        ({ data, item }) => {
          const it = item();
          const lineId = str(form, "dialogueLineId");
          const take = data.takes.find((t) => t.id === str(form, "takeId") && t.dialogueLineId === lineId);
          if (!take) throw new UserFacingError("That take is not a take of this line.");
          const duration = itemDurationMs(it.visual);
          const laidOut = proposePerformance(buildShotContext(data, it.shotId), duration).placements.find(
            (p) => p.dialogueLineId === lineId,
          );
          const startMs =
            it.performance.find((p) => p.dialogueLineId === lineId)?.startMs ??
            laidOut?.startMs ??
            buildShotContext(data, it.shotId).shot.audio.preRollMs;
          const takeOutMs = Math.min(take.durationMs, duration - startMs);
          if (takeOutMs <= 0)
            throw new UserFacingError(
              "The item is too short to play this take at its position. Lengthen the item first.",
            );
          const placement: AudioPlacement = {
            dialogueLineId: lineId,
            takeId: take.id,
            startMs,
            takeInMs: 0,
            takeOutMs,
          };
          return [
            {
              op: "set_performance",
              itemId: it.id,
              placements: [...it.performance.filter((p) => p.dialogueLineId !== lineId), placement],
              performanceBasis: basisNow(data, it.shotId),
            },
          ];
        },
        "Take pinned.",
      ),
    { name: "pinEditItemTake" },
  );
}

/** Re-pins the Shot's CURRENTLY selected takes, laid out as the Shot timeline lays them (an explicit choice). */
export async function repinSelectedTakes(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        ({ data, item }) => {
          const it = item();
          const { placements } = proposePerformance(
            buildShotContext(data, it.shotId),
            itemDurationMs(it.visual),
          );
          return [
            { op: "set_performance", itemId: it.id, placements, performanceBasis: basisNow(data, it.shotId) },
          ];
        },
        "Selected takes pinned.",
      ),
    { name: "repinSelectedTakes" },
  );
}

/** Explicit silence: the whole item (no `dialogueLineId`) or one line. No "silence take" exists: no placement is silence. */
export async function silenceEditItem(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        ({ item }) => {
          const it = item();
          const lineId = str(form, "dialogueLineId");
          if (!lineId) return [{ op: "clear_performance", itemId: it.id }];
          return [
            {
              op: "set_performance",
              itemId: it.id,
              placements: it.performance.filter((p) => p.dialogueLineId !== lineId),
              performanceBasis: it.performanceBasis,
            },
          ];
        },
        "Silence.",
      ),
    { name: "silenceEditItem" },
  );
}

/**
 * The clip's own audio track: muted (default) or included. Including it is refused when the item is not a clip, or
 * when Prism has no record of an audio track in the clip (it would play nothing).
 */
export async function setEditItemClipAudio(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        ({ data, item }) => {
          const it = item();
          const sourceAudio: SourceAudio = str(form, "sourceAudio") === "included" ? "included" : "muted";
          if (sourceAudio === "included") {
            if (it.visual.kind !== "video")
              throw new UserFacingError("Only a generated clip has its own audio.");
            const videoAssetId = it.visual.assetId;
            const asset = data.assets.find((a) => a.id === videoAssetId);
            if (!asset?.channels)
              throw new UserFacingError(
                "Prism has no record of an audio track in this clip, so there is nothing to include.",
              );
          }
          return [{ op: "set_source_audio", itemId: it.id, sourceAudio }];
        },
        "Clip audio updated.",
      ),
    { name: "setEditItemClipAudio" },
  );
}

// ───────────────────────── 3A.4C: cut intent (the Continuity Supervisor's only write) ─────────────────────────

/**
 * Declares the cut INTO `itemId` deliberately discontinuous. `expectedPredecessorId` is the left item the person was
 * looking at; the repository re-reads the edit and refuses when another item is now before `itemId`. Who and when are
 * the signed-in user and the server's clock, never form fields. One revision, like every edit change.
 */
export async function setCutIntent(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        ({ item }) => {
          const kinds = form.getAll("kinds").map(String);
          const scope = form.getAll("scope").map(String);
          if (kinds.some((k) => !(CUT_INTENT_KINDS as readonly string[]).includes(k)))
            throw new UserFacingError("That kind of intentional discontinuity is not known.");
          if (scope.some((c) => !(CONTINUITY_CATEGORIES as readonly string[]).includes(c)))
            throw new UserFacingError("That continuity category is not known.");
          return [
            {
              op: "set_cut_intent",
              itemId: item().id,
              expectedPredecessorId: str(form, "expectedPredecessorId"),
              kinds: kinds as CutIntentKind[],
              scope: scope as ContinuityCategory[],
              note: String(form.get("note") ?? ""),
            },
          ];
        },
        "Intentional discontinuity recorded. It does not change or hide any finding.",
      ),
    { name: "setCutIntent" },
  );
}

/** Removes the declared intent of the cut INTO `itemId` (only that item's). One revision. */
export async function clearCutIntent(form: FormData): Promise<ActionResult> {
  return runAction(
    () => mutate(form, ({ item }) => [{ op: "clear_cut_intent", itemId: item().id }], "Cut intent removed."),
    { name: "clearCutIntent" },
  );
}

// ───────────────────────── 5B-V2 Sequence ─────────────────────────

/** Reset to story order: one `reorder` into Scene order, then Shot order. Scene / Shot structure is never touched. */
export async function resetEditToStoryOrder(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        ({ data, edit }) => {
          if (isStoryOrder(data, edit)) throw new UserFacingError("The Sequence is already in story order.");
          return [{ op: "reorder", itemIds: storyOrderIds(data, edit) }];
        },
        "Back in story order.",
      ),
    { name: "resetEditToStoryOrder" },
  );
}

/**
 * Use current Shot Clips and frames: ONE explicit revision that re-pins every item to its Shot's current selection —
 * the selected Shot Clip (the 2I.1 `use_replacement`, re-validated by the repository), else the current canonical
 * Production Frame for a placeholder (held for the item's duration). Older media is never edited or deleted.
 */
export async function useCurrentShotMedia(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        async ({ data, edit }) => {
          const changes = currentMediaChanges(data, edit, await loadEditMediaFacts(data, edit.episodeId));
          // and each Shot's current sound (docs/sound.md)
          const sounds = soundOps(edit, await currentSoundsOf(data));
          const music = await currentMusicOf(data, edit.episodeId);
          const musicOp = sameMusic(edit, music) ? [] : [{ op: "set_music" as const, music }];
          const ambience = await currentBackgroundsOf(data, edit.episodeId);
          const ambienceOp = sameBackgrounds(edit, ambience)
            ? []
            : [{ op: "set_ambience" as const, ambience }];
          if (changes.length === 0 && sounds.length === 0 && musicOp.length === 0 && ambienceOp.length === 0)
            throw new UserFacingError("Every item already uses its Shot's current media.");
          return [
            ...changes.map((c) =>
              c.kind === "clip"
                ? {
                    op: "use_replacement" as const,
                    itemId: c.itemId,
                    expected: { attemptId: c.attemptId, assetId: c.assetId },
                  }
                : { op: "set_visual" as const, itemId: c.itemId, visual: c.visual },
            ),
            ...sounds,
            ...musicOp,
            ...ambienceOp,
          ];
        },
        "Current Shot Clips, frames, sounds, backgrounds and music pinned.",
      ),
    { name: "useCurrentShotMedia" },
  );
}

/** Sound (docs/sound.md): ONE revision that puts each Shot's current sound under its item. */
export async function useCurrentSounds(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        async ({ data, edit }) => {
          const sounds = await currentSoundsOf(data);
          if (sounds.size === 0)
            throw new UserFacingError("No shot has a sound yet. Make them on the Sound page first.");
          const ops = soundOps(edit, sounds);
          if (ops.length === 0) throw new UserFacingError("Every item already has its shot's current sound.");
          return ops;
        },
        "Each shot's sound is under its clip.",
      ),
    { name: "useCurrentSounds" },
  );
}

/** Music (docs/music.md): ONE revision that puts each scene's current music under it (or takes it away). */
export async function useCurrentMusic(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        async ({ data, edit }) => {
          const music = await currentMusicOf(data, edit.episodeId);
          if (sameMusic(edit, music)) throw new UserFacingError("Every scene already has its current music.");
          return [{ op: "set_music", music }];
        },
        "Each scene's music is under it.",
      ),
    { name: "useCurrentMusic" },
  );
}

/** Backgrounds (docs/sound.md): ONE revision that puts each scene's current background under it. */
export async function useCurrentBackgrounds(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        async ({ data, edit }) => {
          const ambience = await currentBackgroundsOf(data, edit.episodeId);
          if (sameBackgrounds(edit, ambience))
            throw new UserFacingError("Every scene already has its current background.");
          return [{ op: "set_ambience", ambience }];
        },
        "Each scene's background is under it.",
      ),
    { name: "useCurrentBackgrounds" },
  );
}

/** Sound: removes the sound under one item (explicit silence; the sound itself is kept). */
export async function removeEditItemSound(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        ({ item }) => {
          if (!item().sound) throw new UserFacingError("This item has no sound.");
          return [{ op: "set_sound", itemId: item().id, sound: null }];
        },
        "Sound removed from this item.",
      ),
    { name: "removeEditItemSound" },
  );
}

// ───────────────────────── 5B-V3 Episode editing ─────────────────────────

/**
 * The transition INTO an item: `cut` or `dissolve` (+ seconds). Carries the predecessor the person saw; the repository
 * refuses it when another item is now before this one, and refuses a dissolve longer than its neighbours allow.
 */
export async function setEditItemTransition(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        ({ item }) => {
          const kind = str(form, "transition");
          if (kind !== "cut" && kind !== "dissolve")
            throw new UserFacingError("Choose Cut or Cross dissolve.");
          return [
            {
              op: "set_transition",
              itemId: item().id,
              expectedPredecessorId: str(form, "predecessorId"),
              kind,
              durationMs: kind === "dissolve" ? msField(form, "duration", "Dissolve duration") : undefined,
            },
          ];
        },
        "Transition applied.",
      ),
    { name: "setEditItemTransition" },
  );
}

const placementField = (form: FormData): TitlePlacement => {
  const p = str(form, "placement");
  if (!(TITLE_PLACEMENTS as readonly string[]).includes(p))
    throw new UserFacingError("Choose an opening or a closing title.");
  return p as TitlePlacement;
};

/** Creates or replaces the opening / closing title card (text, duration, style). */
export async function setEditTitle(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(
        form,
        () => {
          const style = str(form, "style") || "film";
          if (!(TITLE_STYLES as readonly string[]).includes(style))
            throw new UserFacingError("Unknown title style.");
          return [
            {
              op: "set_title",
              placement: placementField(form),
              title: str(form, "title"),
              subtitle: str(form, "subtitle"),
              durationMs: msField(form, "duration", "Title duration"),
              style: style as TitleStyle,
            },
          ];
        },
        "Title card saved.",
      ),
    { name: "setEditTitle" },
  );
}

export async function removeEditTitle(form: FormData): Promise<ActionResult> {
  return runAction(
    () =>
      mutate(form, () => [{ op: "remove_title", placement: placementField(form) }], "Title card removed."),
    { name: "removeEditTitle" },
  );
}

/** Target of a revision action: the user's project, the edit, and the working revision the page showed. */
async function revisionTarget(form: FormData) {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const edits = await getEpisodeEditRepo();
  const edit = await edits.get(data.project.id, str(form, "editId"));
  if (!edit) throw new UserFacingError("That edit no longer exists.");
  const expectedRevision = Number(str(form, "expectedRevision"));
  if (!Number.isSafeInteger(expectedRevision)) throw new UserFacingError("The edit revision is missing.");
  return { slug, data, edits, edit, expectedRevision };
}

const revisionError = (slug: string, err: unknown): never => {
  if (!(err instanceof EpisodeEditError)) throw err;
  refresh(slug);
  throw new UserFacingError(err.message === EDIT_REVISION_CONFLICT_MESSAGE ? REVISION_CONFLICT : err.message);
};

/** Save revision: freezes the edit's current state as the next numbered revision. The working edit is unchanged. */
export async function saveEditRevision(form: FormData): Promise<ActionResult> {
  return runAction(
    async () => {
      const { slug, data, edits, edit, expectedRevision } = await revisionTarget(form);
      try {
        const saved = await edits.saveRevision({
          editId: edit.id,
          projectId: data.project.id,
          expectedRevision,
          label: str(form, "label"),
          userId: (await getRepo()).currentUserId(),
          now: now(),
        });
        refresh(slug);
        return { ok: true, message: `Saved as revision ${saved.number}.` };
      } catch (err) {
        return revisionError(slug, err);
      }
    },
    { name: "saveEditRevision" },
  );
}

/**
 * Restore: the saved revision's state becomes current as a NEW working revision (and a new saved revision recording
 * the restore). The restored revision itself is never changed; every source is re-checked.
 */
export async function restoreEditRevision(form: FormData): Promise<ActionResult> {
  return runAction(
    async () => {
      const { slug, data, edits, edit, expectedRevision } = await revisionTarget(form);
      try {
        const { revision } = await edits.restoreRevision({
          editId: edit.id,
          projectId: data.project.id,
          expectedRevision,
          revisionId: str(form, "revisionId"),
          userId: (await getRepo()).currentUserId(),
          now: now(),
        });
        refresh(slug);
        return { ok: true, message: `Restored; saved as revision ${revision.number}.` };
      } catch (err) {
        return revisionError(slug, err);
      }
    },
    { name: "restoreEditRevision" },
  );
}
