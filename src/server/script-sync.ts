import "server-only";
import { randomUUID } from "node:crypto";
import { WritingError } from "@/data/writing-repository";
import type { Repository } from "@/data/repository";
import { parseScreenplay, renameCues, syncScript } from "@/domain/script";
import {
  actionBlockSchema,
  dialogueLineSchema,
  sceneSchema,
  type Episode,
  type ProjectData,
} from "@/domain/schemas";
import { changedSceneIds } from "@/domain/story/revisions";
import { castMatcher, personKey, placeMatcher } from "@/domain/episode-prep";
import { sourceFingerprint } from "@/domain/story/source";
import { requireUser } from "./auth";
import { getWritingRepo } from "./story";
import { getRepo, requireProjectFresh } from "./repo";

/**
 * The ONE way an Episode's screenplay text changes (the Script page's "Save & sync structure", an accepted Prism AI
 * revision, a restored revision): parse the text and reconcile it with the stored Scenes / dialogue lines / action
 * blocks, preserving ids and locked dialogue, then store it as the Episode's canonical script. Scenes and lines that
 * vanished are removed only when nothing downstream depends on them (unchanged pre-S2 behaviour).
 */
const now = () => new Date().toISOString();

export async function syncEpisodeScript(data: ProjectData, repo: Repository, episode: Episode, text: string) {
  const parsed = parseScreenplay(text);
  const epScenes = data.scenes.filter((s) => s.episodeId === episode.id);
  const epLines = data.dialogueLines.filter((l) => l.episodeId === episode.id);
  // a stored line answers to its own cue as well as to its Character's name: a cue set to a named person ("TEAMMATE"
  // → Kenji) still finds its line, so its id, its translation and who it is are kept
  const nameOf = (l: (typeof epLines)[number]) => {
    const named = l.characterId
      ? data.characters.find((c) => c.id === l.characterId)?.name.toUpperCase()
      : null;
    return named ? [named, l.speakerLabel] : [l.speakerLabel];
  };
  const epActions = data.actionBlocks.filter((a) => a.episodeId === episode.id);
  const sync = syncScript(parsed, epScenes, epLines, nameOf, epActions);

  // who speaks and where a scene is: by name, or as the creator already set it for the same cue / place elsewhere
  // ("SEAN (CONT'D)" is Sean; a gym set once is that gym in every Episode)
  const castOf = castMatcher(data);
  const placeOf = placeMatcher(data);
  let lineOrder = 0;

  for (const [index, s] of sync.scenes.entries()) {
    const prev = epScenes.find((x) => x.id === s.existingId);
    const scene = sceneSchema.parse({
      id: prev?.id ?? randomUUID(),
      projectId: data.project.id,
      episodeId: episode.id,
      sceneNumber: prev?.sceneNumber ?? String(index + 1),
      slugline: s.parsed.slugline,
      intExt: s.parsed.intExt,
      locationId: placeOf.named(s.parsed.slugline) ?? prev?.locationId ?? placeOf.seen(s.parsed.slugline),
      timeOfDay: s.parsed.timeOfDay,
      summary: prev?.summary ?? "",
      dramaticPurpose: prev?.dramaticPurpose ?? "",
      emotionEntering: prev?.emotionEntering ?? "",
      emotionLeaving: prev?.emotionLeaving ?? "",
      scriptRange: { startLine: s.parsed.startLine, endLine: s.parsed.endLine },
      characterIds: prev?.characterIds ?? [],
      propIds: prev?.propIds ?? [],
      continuityNotes: prev?.continuityNotes ?? "",
      order: index,
    });
    await repo.upsert(data.project.id, "scenes", scene);

    for (const l of s.lines) {
      const prevLine = epLines.find((x) => x.id === l.existingId);
      // the same cue on the same line keeps who it was set to (a cue can be different people in different Episodes)
      const kept =
        prevLine?.characterId &&
        personKey(prevLine.speakerLabel) === personKey(l.parsed.speaker) &&
        data.characters.some((c) => c.id === prevLine.characterId && !c.trashedAt)
          ? prevLine.characterId
          : null;
      const characterId = kept ?? castOf(l.parsed.speaker, episode.id);
      const line = dialogueLineSchema.parse({
        id: prevLine?.id ?? randomUUID(),
        projectId: data.project.id,
        episodeId: episode.id,
        sceneId: scene.id,
        characterId,
        speakerLabel: l.parsed.speaker.toUpperCase(),
        // Locked dialogue is never rewritten by a script edit.
        originalText: prevLine?.locked ? prevLine.originalText : l.parsed.text,
        language: prevLine?.language ?? data.project.defaultLanguage,
        translation: prevLine?.translation ?? null,
        pronunciationNotes: prevLine?.pronunciationNotes ?? "",
        dramaticContext: prevLine?.dramaticContext ?? "",
        subtext: prevLine?.subtext ?? "",
        locked: prevLine?.locked ?? false,
        order: lineOrder++,
        sourceStartLine: l.parsed.line,
        sourceEndLine: l.parsed.endLine,
      });
      await repo.upsert(data.project.id, "dialogueLines", line);
    }

    // Action paragraphs get stable ids too, so shots can reference them and coverage can be computed.
    for (const [order, a] of s.actions.entries()) {
      await repo.upsert(
        data.project.id,
        "actionBlocks",
        actionBlockSchema.parse({
          id: a.existingId ?? randomUUID(),
          projectId: data.project.id,
          episodeId: episode.id,
          sceneId: scene.id,
          text: a.parsed.text,
          order,
          startLine: a.parsed.line,
          endLine: a.parsed.endLine,
        }),
      );
    }
  }

  // Blocks that vanished from the script: unlink them from shots first, so no shot points at nothing.
  for (const id of sync.removedActionIds) {
    for (const shot of data.shots.filter((x) => x.scriptSources.actionBlockIds.includes(id))) {
      await repo.upsert(data.project.id, "shots", {
        ...shot,
        scriptSources: {
          ...shot.scriptSources,
          actionBlockIds: shot.scriptSources.actionBlockIds.filter((x) => x !== id),
        },
        updatedAt: now(),
      });
    }
    await repo.remove(data.project.id, "actionBlocks", id);
  }

  // Remove scenes/lines no longer in the script only when nothing downstream depends on them.
  const usedLineIds = new Set(data.shots.flatMap((s) => s.audio.dialogueLineIds));
  for (const id of sync.removedLineIds) {
    const hasTakes = data.takes.some((t) => t.dialogueLineId === id);
    if (!usedLineIds.has(id) && !hasTakes) await repo.remove(data.project.id, "dialogueLines", id);
  }
  for (const id of sync.removedSceneIds) {
    if (!data.shots.some((s) => s.sceneId === id)) await repo.remove(data.project.id, "scenes", id);
  }

  await repo.upsert(data.project.id, "episodes", { ...episode, scriptText: text, updatedAt: now() });
}

export async function actorId(): Promise<string | null> {
  const user = await requireUser();
  return user.kind === "supabase" ? user.id : null;
}

/**
 * Phase 5B-S2: a manual script save is recorded as an immutable "Creator edit" revision BEFORE the text changes (with
 * the previous text as the baseline when the Episode has no history yet), and Scenes with production breakdown whose
 * text changed are flagged "Story changed after production breakdown". A database without migration 0055 (undefined
 * table) keeps the pre-S2 behaviour: the save proceeds without history.
 */
export async function recordCreatorEdit(data: ProjectData, episode: Episode, text: string) {
  if (text === episode.scriptText) return;
  const scenes = changedSceneIds(episode.scriptText, text, data, episode.id);
  try {
    await (
      await getWritingRepo({ startInlineWorker: false })
    ).recordRevision({
      id: randomUUID(),
      projectId: data.project.id,
      episodeId: episode.id,
      origin: "creator_edit",
      text,
      fingerprint: sourceFingerprint(text),
      previousText: episode.scriptText,
      changedSceneIds: scenes.changed,
      flagSceneIds: scenes.withBreakdown,
      createdBy: await actorId(),
      createdAt: now(),
    });
  } catch (err) {
    if ((err as { code?: string }).code === "42P01" && !(err instanceof WritingError)) return;
    throw err;
  }
}

/**
 * Phase 5B-S2: an Episode created by Apply selected (S1) starts its history with its ORIGINAL IMPORTED SOURCE, linked to
 * the Story proposal, so later creator-approved AI revisions are never mistaken for words from the uploaded screenplay.
 */
export async function recordImportedScript(
  projectId: string,
  episodeId: string,
  text: string,
  storyProposalId: string,
) {
  try {
    await (
      await getWritingRepo({ startInlineWorker: false })
    ).recordRevision({
      id: randomUUID(),
      projectId,
      episodeId,
      origin: "import",
      text,
      fingerprint: sourceFingerprint(text),
      previousText: null,
      storyProposalId,
      createdBy: await actorId(),
      createdAt: now(),
    });
  } catch (err) {
    if ((err as { code?: string }).code === "42P01" && !(err instanceof WritingError)) return;
    throw err;
  }
}

/**
 * Writes people's names into the scripts: in each Episode, each cue given here becomes the name ("TEAMMATE" → "KENJI
 * MORI", parentheses kept). Each changed Episode gets a new script revision (the previous text stays in its history)
 * and its structure is synced exactly like a Script-page save, so every line keeps its id, translation and person.
 * Returns the Episodes changed and how many cues were renamed.
 */
export async function writeNamesIntoScripts(
  slug: string,
  changes: ReadonlyMap<string, ReadonlyMap<string, string>>,
): Promise<{ episodes: number; cues: number }> {
  let episodes = 0;
  let cues = 0;
  for (const [episodeId, to] of changes) {
    if (to.size === 0) continue;
    const data = await requireProjectFresh(slug);
    const episode = data.episodes.find((e) => e.id === episodeId);
    if (!episode) continue;
    const next = renameCues(episode.scriptText, to);
    if (next.renamed === 0 || next.text === episode.scriptText) continue;
    await recordCreatorEdit(data, episode, next.text);
    await syncEpisodeScript(data, await getRepo(), episode, next.text);
    episodes++;
    cues += next.renamed;
  }
  return { episodes, cues };
}
