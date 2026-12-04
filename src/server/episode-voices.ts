import { randomUUID } from "node:crypto";
import type { SubjectAttemptView } from "@/data/generation-repository";
import { parseGenerationPurpose } from "@/domain/generation/schemas";
import {
  performanceTakeSchema,
  voiceProfileSchema,
  type Episode,
  type PerformanceTake,
  type ProjectData,
  type VoiceProfile,
} from "@/domain/schemas";
import { nextTakeNumber } from "@/domain/takes";
import { isRoleName } from "@/domain/supporting-cast";
import {
  episodeLines,
  sampleTextFor,
  slotKey,
  spokenText,
  voiceDescriptionFor,
  voiceSlots,
} from "@/domain/voices";
import {
  ELEVENLABS_DESIGN_PREVIEWS,
  ELEVENLABS_PROVIDER_ID,
  elevenLabsUsdFor,
  elevenLabsUsdPer1kChars,
} from "@/generation/providers/elevenlabs/config";
import { voiceAvailability } from "@/generation/voice-submission";
import { ELEVENLABS_REFUSED, voiceRefusalText } from "@/domain/voices";

/** A design ElevenLabs turned down: before #217 such a refusal was recorded as elevenlabs_http_403. */
const REFUSED_CODES = new Set([ELEVENLABS_REFUSED, "elevenlabs_http_403"]);
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";
import { getRepo } from "./repo";
import { viewSlots } from "./auto-add-views";
import { visualRoleOf } from "@/domain/visual-bible";
import { previewUrl } from "@/lib/utils";

/** The picture that shows who a Character is: its canonical identity, else its front view, else any of its pictures. */
function pictureOf(data: ProjectData, characterId: string): string | null {
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const canonical = data.identityRefs.find(
    (r) => r.characterId === characterId && visualRoleOf(r) === "canonical",
  )?.assetId;
  const front = viewSlots(data, characterId).front?.asset?.id;
  for (const id of [canonical, front]) {
    const url = id ? previewUrl(assets.get(id)) : null;
    if (url) return url;
  }
  // else the first of its pictures that can be shown
  for (const r of data.identityRefs) {
    const url = r.characterId === characterId && r.assetId ? previewUrl(assets.get(r.assetId)) : null;
    if (url) return url;
  }
  return null;
}

/**
 * VOICES FOR EVERY LINE (docs/voices.md), read side: who speaks in an episode and with which voice, which lines have a
 * recording, and what is being made. A finished line becomes its line's chosen take, and a kept voice becomes its
 * Character's voice, when the page is read (`autoUseVoices`).
 */

export interface VoiceSample {
  attemptId: string;
  assetId: string;
  url: string;
  generatedVoiceId: string;
}

export interface EpisodeVoiceSpeaker {
  /** the voice slot (docs/voices.md): a Character, or an extra in one scene */
  key: string;
  characterId: string;
  /** an extra's scene, or null */
  sceneId: string | null;
  sceneNumber: string | null;
  /** "Yumeko", or "Student 2" */
  name: string;
  /** the Character's picture (its canonical identity, else its front view, else its first reference), to see who
   * the voice is for */
  pictureUrl: string | null;
  /** the Character's own page */
  characterHref: string;
  /** an extra: the other speakers of the same part that have a voice, to give this one the same voice */
  sameAs: Array<{ key: string; name: string }>;
  lineCount: number;
  /** how they sound: the kept voice's description, else one written from the Character */
  description: string;
  /** what a new voice is heard reading (null: too few words in the episode to design one) */
  sampleText: string | null;
  /** `own`: copied from the creator's own recording */
  voice: { voiceId: string; sampleUrl: string | null; own: boolean } | null;
  /** the newest design's samples, when they are newer than the kept voice */
  samples: VoiceSample[];
  working: "designing" | "keeping" | "cloning" | null;
  failed: string | null;
  /** the price of designing (cost, USD), null when there is nothing to design from */
  designUsd: number | null;
}

export interface EpisodeVoiceLine {
  id: string;
  sceneNumber: string;
  shotCode: string | null;
  characterId: string | null;
  speaker: string;
  text: string;
  take: { id: string; url: string | null; durationMs: number; generated: boolean } | null;
  making: boolean;
  /** …on the server's waiting list: the worker starts it as a slot frees up (docs/film-waiting-list.md) */
  waiting: boolean;
  failed: string | null;
  /** the newest failed try (so a failure seen again is not taken for a new one) */
  failedTry: string | null;
  /** the price of recording it now (cost, USD); null when its speaker has no voice yet */
  usd: number | null;
}

export interface EpisodeVoicesState {
  /** whether voices can be made on this server (and why not) */
  available: { ok: true } | { ok: false; reason: string };
  /** ElevenLabs is set up but the database update (migration 0072) is missing */
  needsUpdate: boolean;
  speakers: EpisodeVoiceSpeaker[];
  lines: EpisodeVoiceLine[];
  activeInProject: number;
  atOnce: number;
}

const assetUrl = (id: string) => `/api/assets/${id}`;
const purposeOf = (v: SubjectAttemptView) => parseGenerationPurpose(v.attempt.request?.purpose);
/** an attempt that gives a Character its voice: a designed sample kept, or a voice copied from a recording */
const makesVoice = (v: SubjectAttemptView) => purposeOf(v) === "voice_keep" || purposeOf(v) === "voice_clone";
const inFlight = (v: SubjectAttemptView) => v.attempt.status === "queued" || v.attempt.status === "running";
const factOf = (v: SubjectAttemptView, position: number, key: string): string | null => {
  const o = v.outputs.find((x) => x.output.position === position);
  const facts = (o?.output.provenance as { facts?: Record<string, unknown> } | undefined)?.facts;
  const f = facts?.[key];
  return typeof f === "string" && f ? f : null;
};

/** A Character's voice made here (ElevenLabs, with a voice id), if any; an extra's for one scene when `sceneId` is set. */
export const keptVoiceOf = (
  data: Pick<ProjectData, "voiceProfiles">,
  characterId: string,
  sceneId: string | null = null,
): VoiceProfile | null =>
  data.voiceProfiles.find(
    (p) =>
      p.characterId === characterId &&
      (p.sceneId ?? null) === sceneId &&
      p.provider === ELEVENLABS_PROVIDER_ID &&
      !!p.providerVoiceId,
  ) ?? null;

/** Whether a Character is an extra (a part named for what someone is), voiced once per scene. */
export const isExtra = (data: Pick<ProjectData, "characters">, characterId: string | null) => {
  const c = characterId ? data.characters.find((x) => x.id === characterId) : null;
  return !!c && isRoleName(c.name);
};

/** The voice a line is spoken in: its speaker's, or for an extra, the speaker of that scene's. */
export const voiceOfLine = (
  data: Pick<ProjectData, "voiceProfiles" | "characters">,
  line: { characterId: string | null; sceneId: string },
): VoiceProfile | null =>
  line.characterId
    ? keptVoiceOf(data, line.characterId, isExtra(data, line.characterId) ? line.sceneId : null)
    : null;

/** The voice slot an attempt belongs to (its Character, and an extra's scene from its snapshot). */
export const slotOfAttempt = (v: SubjectAttemptView) => {
  const scene = (v.attempt.packageSnapshot as { sceneId?: unknown } | null)?.sceneId;
  return slotKey(v.attempt.characterId!, typeof scene === "string" && scene ? scene : null);
};

/** The voice attempts of the project; [] where the database update is missing (and says so). */
async function voiceAttempts(
  projectId: string,
): Promise<{ views: SubjectAttemptView[]; needsUpdate: boolean }> {
  try {
    return {
      views: await (await getGenerationRepo({ startInlineWorker: false })).listVoiceAttempts(projectId),
      needsUpdate: false,
    };
  } catch (err) {
    if ((err as { code?: string }).code === "42703") return { views: [], needsUpdate: true };
    throw err;
  }
}

export async function episodeVoicesState(data: ProjectData, episode: Episode): Promise<EpisodeVoicesState> {
  const registry = getRegistry();
  const available = voiceAvailability(registry);
  const rate = elevenLabsUsdPer1kChars(process.env);
  const { views, needsUpdate } = await voiceAttempts(data.project.id);
  const lines = episodeLines(data, episode.id);
  const byCharacter = new Map<string, SubjectAttemptView[]>();
  const byLine = new Map<string, SubjectAttemptView[]>();
  for (const v of views) {
    const lineId = v.attempt.dialogueLineId ?? null;
    if (lineId) byLine.set(lineId, [...(byLine.get(lineId) ?? []), v]);
    else if (v.attempt.characterId)
      byCharacter.set(slotOfAttempt(v), [...(byCharacter.get(slotOfAttempt(v)) ?? []), v]);
  }

  const slots = voiceSlots(data.characters, lines, isRoleName);
  const labelOf = new Map(slots.map((x) => [x.key, x.label]));
  const speakers: EpisodeVoiceSpeaker[] = [];
  for (const slot of slots) {
    const { characterId, sceneId } = slot;
    const character = data.characters.find((c) => c.id === characterId);
    if (!character) continue;
    const own = slot.lines;
    const kept = keptVoiceOf(data, characterId, sceneId);
    const tries = (byCharacter.get(slot.key) ?? []).sort((a, b) =>
      b.attempt.createdAt.localeCompare(a.attempt.createdAt),
    );
    const newest = tries[0] ?? null;
    const design =
      tries.find((v) => purposeOf(v) === "voice_design" && v.attempt.status === "succeeded") ?? null;
    const keptBy = kept
      ? (tries.find((v) => makesVoice(v) && factOf(v, 0, "voiceId") === kept.providerVoiceId) ?? null)
      : null;
    const keptAt = keptBy?.attempt.createdAt ?? null;
    const samples: VoiceSample[] =
      design && (!kept || !keptAt || design.attempt.createdAt > keptAt)
        ? design.outputs
            .sort((a, b) => a.output.position - b.output.position)
            .flatMap((o) => {
              const id = factOf(design, o.output.position, "generatedVoiceId");
              return id
                ? [
                    {
                      attemptId: design.attempt.id,
                      assetId: o.asset.id,
                      url: assetUrl(o.asset.id),
                      generatedVoiceId: id,
                    },
                  ]
                : [];
            })
        : [];
    const lastDesign = tries.find((v) => purposeOf(v) === "voice_design") ?? null;
    const sampleText = sampleTextFor(own.map((l) => l.line));
    const language = own[0]?.line.language ?? "ja";
    speakers.push({
      key: slot.key,
      pictureUrl: pictureOf(data, characterId),
      characterHref: `/projects/${data.project.slug}/characters/${characterId}`,
      characterId,
      sceneId,
      sceneNumber: slot.sceneNumber,
      name: slot.label,
      sameAs: sceneId
        ? slots
            .filter(
              (x) =>
                x.characterId === characterId &&
                x.key !== slot.key &&
                !!keptVoiceOf(data, characterId, x.sceneId),
            )
            .map((x) => ({ key: x.key, name: x.label }))
        : [],
      lineCount: own.length,
      // the words last used to design a voice (kept or not), else the kept voice's, else ones written from the Character
      // (never words ElevenLabs turned down: those would only be turned down again)
      description:
        (lastDesign &&
        (!keptAt || lastDesign.attempt.createdAt > keptAt) &&
        !REFUSED_CODES.has(lastDesign.job?.lastErrorCode ?? "")
          ? lastDesign.attempt.prompt
          : "") ||
        kept?.description ||
        voiceDescriptionFor(character, language),
      sampleText,
      voice: kept
        ? {
            voiceId: kept.providerVoiceId!,
            sampleUrl: kept.sampleAssetIds[0] ? assetUrl(kept.sampleAssetIds[0]) : null,
            own: !!keptBy && purposeOf(keptBy) === "voice_clone",
          }
        : null,
      samples,
      working:
        newest && inFlight(newest)
          ? purposeOf(newest) === "voice_keep"
            ? "keeping"
            : purposeOf(newest) === "voice_clone"
              ? "cloning"
              : "designing"
          : null,
      failed:
        newest && newest.attempt.status === "failed"
          ? newest.job?.lastErrorCode === ELEVENLABS_REFUSED
            ? voiceRefusalText("design")
            : newest.job?.lastErrorMessage || "The last try did not finish."
          : null,
      designUsd: sampleText
        ? elevenLabsUsdFor([...sampleText].length * ELEVENLABS_DESIGN_PREVIEWS, rate)
        : null,
    });
  }

  const rows: EpisodeVoiceLine[] = lines.map(({ line, sceneNumber, shotCode }) => {
    const take = data.takes.find((t) => t.dialogueLineId === line.id && t.selected && !t.archived) ?? null;
    const tries = (byLine.get(line.id) ?? []).sort((a, b) =>
      b.attempt.createdAt.localeCompare(a.attempt.createdAt),
    );
    const newest = tries[0] ?? null;
    const voice = voiceOfLine(data, line);
    const text = spokenText(line);
    return {
      id: line.id,
      sceneNumber,
      shotCode,
      characterId: line.characterId,
      speaker:
        (line.characterId
          ? (labelOf.get(slotKey(line.characterId, isExtra(data, line.characterId) ? line.sceneId : null)) ??
            data.characters.find((c) => c.id === line.characterId)?.name)
          : null) ??
        (line.speakerLabel || "Unknown"),
      text,
      take: take
        ? {
            id: take.id,
            url: take.audioAssetId ? assetUrl(take.audioAssetId) : null,
            durationMs: take.durationMs,
            generated: take.sourceType === "generated_voice",
          }
        : null,
      making: tries.some(inFlight),
      waiting: tries.some((v) => inFlight(v) && !!v.job?.waitingForSlot),
      failed:
        newest && newest.attempt.status === "failed"
          ? newest.job?.lastErrorCode === ELEVENLABS_REFUSED
            ? voiceRefusalText("line")
            : newest.job?.lastErrorMessage || "The last try did not finish."
          : null,
      failedTry: newest && newest.attempt.status === "failed" ? newest.attempt.id : null,
      usd: voice && text ? elevenLabsUsdFor([...text].length, rate) : null,
    };
  });

  const activeInProject = (
    await (await getGenerationRepo({ startInlineWorker: false })).listActiveProjectJobs(data.project.id)
  ).length;
  return {
    available,
    needsUpdate,
    speakers,
    lines: rows,
    activeInProject,
    atOnce: getGenerationConfig().limits.maxActivePerProject,
  };
}

/** The state, or null when it cannot be worked out (logged; the page still opens). */
export async function episodeVoicesStateOrNull(
  data: ProjectData,
  episode: Episode,
): Promise<EpisodeVoicesState | null> {
  try {
    return await episodeVoicesState(data, episode);
  } catch (err) {
    console.error("[episode-voices] the voices step could not be read", { episodeId: episode.id, err });
    return null;
  }
}

/**
 * Finished voices are put to use: a kept voice becomes its Character's voice (its sample with it), and a line spoken
 * here becomes the line's chosen take, once, while the line still says what was spoken. Runs when the Shots page is
 * read; whatever goes wrong is logged and the project is returned as read.
 */
export async function autoUseVoices(data: ProjectData): Promise<ProjectData> {
  try {
    return await putVoicesToUse(data);
  } catch (err) {
    console.error("[episode-voices] finished voices could not be put to use", { err });
    return data;
  }
}

async function putVoicesToUse(data: ProjectData): Promise<ProjectData> {
  const { views } = await voiceAttempts(data.project.id);
  if (views.length === 0) return data;
  const repo = await getRepo();
  let profiles = data.voiceProfiles;
  let takes = data.takes;
  const assets = new Map(data.assets.map((a) => [a.id, a]));

  // kept voices: the newest keep of each speaker (a Character, or an extra in one scene) is put to use once; a voice the
  // creator changed since (the same voice as another speaker) is never put back
  const keeps = views
    .filter((v) => makesVoice(v) && v.attempt.status === "succeeded" && v.attempt.characterId)
    .sort((a, b) => b.attempt.createdAt.localeCompare(a.attempt.createdAt));
  const doneSlots = new Set<string>();
  for (const v of keeps) {
    const characterId = v.attempt.characterId!;
    const slot = slotOfAttempt(v);
    if (doneSlots.has(slot)) continue;
    doneSlots.add(slot);
    const sceneId = slot === characterId ? null : slot.slice(characterId.length + 1);
    const voiceId = factOf(v, 0, "voiceId");
    if (!voiceId) continue;
    const current = keptVoiceOf({ voiceProfiles: profiles }, characterId, sceneId);
    if (current?.providerVoiceId === voiceId || current?.sourceAttemptId === v.attempt.id) continue;
    const character = data.characters.find((c) => c.id === characterId);
    if (!character) continue;
    const sample = v.outputs.find((o) => o.output.position === 0)?.asset.id ?? null;
    const existing =
      profiles.find((p) => p.characterId === characterId && (p.sceneId ?? null) === sceneId) ?? null;
    const profile = voiceProfileSchema.parse({
      ...(existing ?? {
        id: randomUUID(),
        projectId: data.project.id,
        characterId,
        language: "ja",
        locale: "",
        pitchNotes: "",
        timbreNotes: "",
        accent: "",
        speakingStyle: "",
        emotionalRange: "",
        pronunciationRules: [],
        locked: false,
      }),
      name: `${character.name}${sceneId ? " (extra)" : ""} (ElevenLabs)`,
      provider: ELEVENLABS_PROVIDER_ID,
      providerVoiceId: voiceId,
      description: v.attempt.prompt,
      sampleAssetIds: sample ? [sample] : [],
      ...(sceneId ? { sceneId } : {}),
      sourceAttemptId: v.attempt.id,
    });
    await repo.upsert(data.project.id, "voiceProfiles", profile);
    profiles = [...profiles.filter((p) => p.id !== profile.id), profile];
  }

  // spoken lines: each finished line attempt becomes a take once (its audio is not yet any take's)
  const used = new Set(takes.map((t) => t.audioAssetId).filter(Boolean));
  const spoken = views
    .filter(
      (v) => purposeOf(v) === "line_voice" && v.attempt.status === "succeeded" && v.attempt.dialogueLineId,
    )
    .sort((a, b) => a.attempt.createdAt.localeCompare(b.attempt.createdAt));
  for (const v of spoken) {
    const out = v.outputs.find((o) => o.output.position === 0);
    if (!out || used.has(out.asset.id)) continue;
    const line = data.dialogueLines.find((l) => l.id === v.attempt.dialogueLineId);
    // the line changed since it was spoken: the recording is not this line any more
    if (!line || spokenText(line) !== v.attempt.prompt.trim()) continue;
    const asset = assets.get(out.asset.id) ?? out.asset;
    const durationMs = asset.durationMs ?? v.attempt.durationMs;
    if (!durationMs || durationMs <= 0) continue;
    const take: PerformanceTake = performanceTakeSchema.parse({
      id: randomUUID(),
      projectId: data.project.id,
      dialogueLineId: line.id,
      characterId: line.characterId,
      voiceProfileId: voiceOfLine({ voiceProfiles: profiles, characters: data.characters }, line)?.id ?? null,
      sourceType: "generated_voice",
      audioAssetId: asset.id,
      durationMs,
      durationSource: "server_metadata",
      waveform: null,
      transcript: line.originalText,
      takeNumber: nextTakeNumber(takes, line.id),
      notes: "Made with Voices for every line.",
      rating: 0,
      // the newest recording is the line's chosen take (Record again replaces the choice)
      selected: true,
      archived: false,
      createdAt: v.attempt.createdAt,
    });
    const others = takes
      .filter((t) => t.dialogueLineId === line.id && t.selected)
      .map((t) => ({ ...t, selected: false }));
    if (others.length) await repo.upsertMany(data.project.id, "takes", others);
    await repo.upsert(data.project.id, "takes", take);
    takes = [...takes.map((t) => (t.dialogueLineId === line.id ? { ...t, selected: false } : t)), take];
    used.add(asset.id);
  }
  if (profiles === data.voiceProfiles && takes === data.takes) return data;
  return { ...data, voiceProfiles: profiles, takes };
}
