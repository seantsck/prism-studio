"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { GenerationSubmitError } from "@/data/generation-repository";
import { userPrice } from "@/domain/pricing/user-price";
import { episodeLines, sampleTextFor, spokenText, VOICE_DESCRIPTION_MAX } from "@/domain/voices";
import { prepareVoice, type VoiceWork } from "@/generation/voice-submission";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { isExtra, keptVoiceOf, slotOfAttempt, voiceOfLine } from "./episode-voices";
import { getGenerationConfig, getGenerationRepo, getRegistry } from "./generation";
import { discardUpload, hasFile, ingestUpload } from "./ingest-upload";
import { getRepo, requireProjectFresh } from "./repo";
import { recordRun } from "./run-notifications";
import { sendSubjectBatch } from "./subject-batch";
import { voiceProfileSchema, type ProjectData } from "@/domain/schemas";
import { slotKey } from "@/domain/voices";

/**
 * VOICES FOR EVERY LINE (docs/voices.md): design a speaker's voice, keep one of the samples, and record the lines, each
 * on the existing queue at the price the creator confirmed.
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const refresh = (slug: string) => revalidatePath(`/projects/${slug}`, "layout");
const NEEDS_0072 = "Voices need a one-time database update (migration 0072) that has not been applied yet.";
/** a submission that only has to wait (every slot taken, too many at once) */
const LATER = new Set(["project_busy", "throttled"]);

async function submit(data: ProjectData, work: VoiceWork, key: string, waitForSlot = false) {
  const user = await requireUser();
  const prepared = prepareVoice({
    data,
    work,
    registry: getRegistry(),
    userId: user.kind === "supabase" ? user.id : null,
    idempotencyKey: key,
    config: getGenerationConfig(),
  });
  if (!prepared.ok)
    return { ok: false as const, why: prepared.reasons.slice(0, 2).join(" · "), later: false };
  try {
    const created = await (
      await getGenerationRepo()
    ).createSubjectImageAttempt({ ...prepared.input, ...(waitForSlot ? { waitForSlot } : {}) });
    return { ok: true as const, estimate: prepared.estimate.amount ?? 0, attemptId: created.attempt.id };
  } catch (err) {
    if (err instanceof GenerationSubmitError || (err as { name?: string }).name === "GenerationSubmitError") {
      const code = (err as GenerationSubmitError).code;
      return { ok: false as const, why: (err as Error).message, later: LATER.has(code) };
    }
    // a database without migration 0072: no line column, or audio refused for a Character
    const pg = (err as { code?: string }).code;
    if (pg === "42703" || pg === "23514") throw new UserFacingError(NEEDS_0072);
    throw err;
  }
}

function confirmed(form: FormData, total: number) {
  const raw = str(form, "confirmedTotalUsd");
  const n = Number(raw);
  if (total > 0 && (!raw || !Number.isFinite(n) || n + 1e-9 < total))
    throw new UserFacingError(
      `The price is now $${(userPrice(total) ?? 0).toFixed(2)}. Reload the page to see it, then confirm again. Nothing was started.`,
    );
}

/**
 * The speaker a form is about: a Character, or for an extra (a part named for what someone is) the one who speaks in a
 * scene, whose lines are the episode's lines of that part in that scene.
 */
function speakerOf(form: FormData, data: ProjectData) {
  const characterId = str(form, "characterId");
  const character = data.characters.find((c) => c.id === characterId);
  if (!character) throw new UserFacingError("That character no longer exists.");
  const lines = episodeLines(data, str(form, "episodeId")).filter((l) => l.line.characterId === characterId);
  if (!isExtra(data, characterId)) return { character, characterId, sceneId: null, lines };
  const sceneId = str(form, "sceneId");
  const inScene = lines.filter((l) => l.line.sceneId === sceneId);
  if (!sceneId || inScene.length === 0)
    throw new UserFacingError(`Choose which ${character.name} this is: reload the page and try again.`);
  return { character, characterId, sceneId, lines: inScene };
}

/** Three sample voices for a speaker, from how they sound, read in their own lines of the episode. */
async function designVoice_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const { characterId, sceneId, lines: own } = speakerOf(form, data);
  const description = str(form, "description").slice(0, VOICE_DESCRIPTION_MAX);
  if (!description) throw new UserFacingError("Describe how this person sounds first.");
  const sampleText = sampleTextFor(own.map((l) => l.line));
  if (!sampleText)
    throw new UserFacingError("This person has too few words in the episode to hear a sample voice.");
  const prepared = prepareVoice({
    data,
    work: { kind: "voice_design", characterId, sceneId, description, sampleText },
    registry: getRegistry(),
    userId: null,
    idempotencyKey: "price-only",
    config: getGenerationConfig(),
  });
  if (!prepared.ok) throw new UserFacingError(prepared.reasons.slice(0, 2).join(" · "));
  confirmed(form, prepared.estimate.amount ?? 0);
  const key = str(form, "idempotencyKey");
  const out = await submit(
    data,
    { kind: "voice_design", characterId, sceneId, description, sampleText },
    `voice-design-${key.length >= 8 ? key : randomUUID()}`,
  );
  if (!out.ok) throw new UserFacingError(out.later ? `Not started yet: ${out.why}` : out.why);
  refresh(slug);
  return { ok: true, message: "ElevenLabs is making three sample voices…" };
}

/** One of the samples becomes the speaker's voice (saved in the ElevenLabs account; not charged per character). */
async function keepVoice_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const { character, characterId, sceneId } = speakerOf(form, data);
  const views = await (await getGenerationRepo()).listVoiceAttempts(data.project.id);
  const design = views.find(
    (v) =>
      v.attempt.id === str(form, "attemptId") &&
      v.attempt.characterId === characterId &&
      slotOfAttempt(v) === slotKey(characterId, sceneId),
  );
  const sample = design?.outputs.find((o) => o.asset.id === str(form, "assetId"));
  const facts = (sample?.output.provenance as { facts?: Record<string, unknown> } | undefined)?.facts;
  const generatedVoiceId = typeof facts?.generatedVoiceId === "string" ? facts.generatedVoiceId : "";
  if (!design || !sample || !generatedVoiceId)
    throw new UserFacingError("That sample voice is no longer available. Design the voice again.");
  const key = str(form, "idempotencyKey");
  const out = await submit(
    data,
    {
      kind: "voice_keep",
      characterId,
      sceneId,
      description: design.attempt.prompt,
      voiceName: `${character.name} · ${data.project.title}`.slice(0, 100),
      generatedVoiceId,
      sampleAssetId: sample.asset.id,
    },
    `voice-keep-${key.length >= 8 ? key : randomUUID()}`,
  );
  if (!out.ok) throw new UserFacingError(out.later ? `Not started yet: ${out.why}` : out.why);
  refresh(slug);
  return { ok: true, message: `Saving this voice for ${character.name}…` };
}

/** The longest recording the site takes in one request (a minute or two of MP3 or M4A is far less). */
const MAX_RECORDING_BYTES = 4 * 1024 * 1024;
const MIN_RECORDING_MS = 10_000;

/**
 * The creator's own voice: a recording of them speaking becomes a speaker's voice (ElevenLabs Instant Voice Cloning,
 * part of the plan). Only with the creator's word that the voice is theirs, or that they may use it.
 */
async function cloneVoice_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const { character, characterId, sceneId } = speakerOf(form, data);
  if (str(form, "consent") !== "1")
    throw new UserFacingError("Confirm that this is your voice, or that you have permission to use it.");
  const file = hasFile(form, "recording");
  if (!file) throw new UserFacingError("Choose a recording of the voice first.");
  if (file.size > MAX_RECORDING_BYTES)
    throw new UserFacingError("That recording is larger than 4 MB. Use an MP3 or M4A of one to two minutes.");
  const repo = await getRepo();
  const user = await requireUser();
  const ingested = await ingestUpload(data, repo.currentUserId(), file, {
    allowed: ["audio"],
    purpose: "reference_audio",
    source: "upload",
    tags: ["voice", "own-recording"],
    notes: `Recording for ${character.name}'s voice (the creator confirmed they may use this voice).`,
    metadata: { voiceFor: characterId, consent: { confirmedBy: user.id, at: new Date().toISOString() } },
  });
  if ((ingested.audio?.durationMs ?? 0) < MIN_RECORDING_MS) {
    await discardUpload(ingested.asset);
    throw new UserFacingError(
      "That recording is shorter than 10 seconds. One to two minutes of clear speech works best.",
    );
  }
  await repo.upsert(data.project.id, "assets", ingested.asset);
  const withRecording = { ...data, assets: [...data.assets, ingested.asset] };
  const key = str(form, "idempotencyKey");
  // (the recording stays in the project whatever happens next: it can be used again)
  const out = await submit(
    withRecording,
    {
      kind: "voice_clone",
      characterId,
      sceneId,
      description: str(form, "description").slice(0, VOICE_DESCRIPTION_MAX) || `${character.name}'s voice`,
      voiceName: `${character.name} (own voice) · ${data.project.title}`.slice(0, 100),
      recordingAssetId: ingested.asset.id,
    },
    `voice-clone-${key.length >= 8 ? key : randomUUID()}`,
  );
  if (!out.ok) throw new UserFacingError(out.later ? `Not started yet: ${out.why}` : out.why);
  refresh(slug);
  return { ok: true, message: `Making ${character.name}'s voice from your recording…` };
}

/**
 * An extra speaks in the voice another speaker of the same part already has ("Student 2 sounds like Student 1"): the
 * voice is copied, nothing is made and nothing is charged. A voice made for this speaker later replaces it.
 */
async function sameVoiceAs_impl(form: FormData): Promise<ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const { character, characterId, sceneId } = speakerOf(form, data);
  if (!sceneId) throw new UserFacingError(`${character.name} has one voice for the whole episode.`);
  const fromScene = str(form, "fromSceneId");
  const from = fromScene && fromScene !== sceneId ? keptVoiceOf(data, characterId, fromScene) : null;
  if (!from?.providerVoiceId) throw new UserFacingError("That speaker has no voice to copy yet.");
  // the newest voice kept or copied for this speaker (even one still being made) is accounted for, so it is not put back over the copy
  const views = await (await getGenerationRepo()).listVoiceAttempts(data.project.id);
  const slot = slotKey(characterId, sceneId);
  const newest = views
    .filter(
      (v) =>
        v.attempt.characterId === characterId &&
        ["voice_keep", "voice_clone"].includes(String(v.attempt.request?.purpose)) &&
        slotOfAttempt(v) === slot,
    )
    .sort((a, b) => b.attempt.createdAt.localeCompare(a.attempt.createdAt))[0];
  const existing = keptVoiceOf(data, characterId, sceneId);
  const profile = voiceProfileSchema.parse({
    ...from,
    id: existing?.id ?? randomUUID(),
    sceneId,
    sourceAttemptId: newest?.attempt.id ?? null,
  });
  await (await getRepo()).upsert(data.project.id, "voiceProfiles", profile);
  refresh(slug);
  return { ok: true, message: "Same voice. Nothing was charged." };
}

export interface RecordLinesResult {
  ok: true;
  started: string[];
  waiting: string[];
  skipped: Array<{ id: string; why: string }>;
  /** recorded to be told about when it is done (email / push) */
  told: boolean;
  message: string;
}

/**
 * The lines asked for are recorded, as many as the project has free slots now; the rest wait on the server and start on
 * their own as slots free up (docs/film-waiting-list.md). A line already being recorded, or whose speaker has no voice, is not recorded. `again`: record
 * lines that already have a chosen take (Record again).
 */
async function recordLines_impl(form: FormData): Promise<RecordLinesResult | ActionResult> {
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const episodeId = str(form, "episodeId");
  if (!data.episodes.some((e) => e.id === episodeId))
    throw new UserFacingError("Choose one of this project's Episodes.");
  const wanted = str(form, "lineIds").split(",").filter(Boolean);
  if (wanted.length === 0) throw new UserFacingError("Choose which lines to record.");
  const again = str(form, "again") === "1";
  const generation = await getGenerationRepo();
  const views = await generation.listVoiceAttempts(data.project.id);
  const busy = new Set(
    views
      .filter((v) => v.attempt.status === "queued" || v.attempt.status === "running")
      .map((v) => v.attempt.dialogueLineId),
  );
  const lines = new Map(episodeLines(data, episodeId).map((l) => [l.line.id, l]));
  const todo: Array<{ id: string; work: VoiceWork; usd: number }> = [];
  const skipped: Array<{ id: string; why: string }> = [];
  const registry = getRegistry();
  const config = getGenerationConfig();
  for (const id of wanted) {
    const l = lines.get(id);
    if (!l || busy.has(id)) continue;
    if (!again && data.takes.some((t) => t.dialogueLineId === id && t.selected && !t.archived)) continue;
    const voice = voiceOfLine(data, l.line);
    if (!voice?.providerVoiceId) {
      skipped.push({ id, why: "its speaker has no voice yet" });
      continue;
    }
    const work: VoiceWork = {
      kind: "line_voice",
      lineId: id,
      characterId: l.line.characterId,
      voiceId: voice.providerVoiceId,
      text: spokenText(l.line),
      previousText: l.previousText,
      nextText: l.nextText,
    };
    const priced = prepareVoice({ data, work, registry, userId: null, idempotencyKey: "price-only", config });
    if (!priced.ok) skipped.push({ id, why: priced.reasons[0] ?? "it cannot be recorded" });
    else todo.push({ id, work, usd: priced.estimate.amount ?? 0 });
  }
  confirmed(
    form,
    todo.reduce((s, t) => s + t.usd, 0),
  );

  // the free slots start now; the rest wait on the server and start on their own (subject-batch.ts)
  const batch = await sendSubjectBatch(data.project.id, todo, (t, waitForSlot) =>
    submit(data, t.work, `line-voice-${t.id}-${randomUUID()}`, waitForSlot),
  );
  const { started, waiting } = batch;
  skipped.push(...batch.skipped);
  const told =
    batch.tries.length > 0 &&
    (await recordRun({
      kind: "voices",
      projectId: data.project.id,
      title: `${data.episodes.find((e) => e.id === episodeId)?.title || "Episode"}: lines`,
      path: `/projects/${slug}/voices?ep=${data.episodes.find((e) => e.id === episodeId)?.slug ?? ""}`,
      attemptIds: batch.tries,
    }));
  if (started.length || waiting.length) refresh(slug);
  const s = (n: number) => (n === 1 ? "" : "s");
  const why = skipped.length
    ? ` Not recorded: ${[...new Set(skipped.map((x) => x.why))].slice(0, 2).join("; ")} (${skipped.length} line${s(skipped.length)}).`
    : "";
  return {
    ok: true,
    started,
    waiting,
    skipped,
    told,
    message:
      started.length === 0
        ? waiting.length
          ? `Every slot is busy: ${waiting.length} line${s(waiting.length)} wait${waiting.length === 1 ? "s" : ""} on the server and start on their own as slots free up.`
          : why.trim() || "Nothing left to record."
        : `Recording ${started.length} line${s(started.length)}.${waiting.length ? ` ${waiting.length} more wait${waiting.length === 1 ? "s" : ""} on the server for a free slot (the page can be closed).` : ""}${why}`,
  };
}

export async function designVoice(form: FormData): Promise<ActionResult> {
  return runAction(() => designVoice_impl(form), { name: "designVoice" });
}

export async function keepVoice(form: FormData): Promise<ActionResult> {
  return runAction(() => keepVoice_impl(form), { name: "keepVoice" });
}

export async function cloneVoice(form: FormData): Promise<ActionResult> {
  return runAction(() => cloneVoice_impl(form), { name: "cloneVoice" });
}

export async function sameVoiceAs(form: FormData): Promise<ActionResult> {
  return runAction(() => sameVoiceAs_impl(form), { name: "sameVoiceAs" });
}

export async function recordLines(form: FormData): Promise<RecordLinesResult | ActionResult> {
  return (await runAction(() => recordLines_impl(form), { name: "recordLines" })) as
    RecordLinesResult | ActionResult;
}
