"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import type { Episode, ProjectData } from "@/domain/schemas";
import { shotSchema } from "@/domain/schemas";
import { episodeShots } from "@/domain/shot-ready";
import { applySplit, splitBatches, splitInstruction } from "@/domain/shot-split";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { getRepo, requireProjectFresh } from "./repo";
import { quoteShotSplit } from "./series-start";
import {
  longShotsOf,
  minPartMsOf,
  openSplitRequests,
  partLengths,
  plansOf,
  seriesLook,
  splitInputOf,
} from "./shot-splits";
import { getWritingRepo } from "./story";
import { askPrism } from "./writing-actions";

/**
 * SPLIT LONG SHOTS (docs/shot-splits.md). Asking costs a few cents with a paid writer (the total is shown and
 * confirmed first; one request per batch of a Scene's long Shots that fits). Applying is free and changes only the
 * Shots ticked: the original becomes part 1 (its pictures and clips stay as its history), the new parts follow it.
 * Nothing is deleted.
 */
const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const refresh = (slug: string) => revalidatePath(`/projects/${slug}`, "layout");

function episodeOf(data: ProjectData, form: FormData): Episode {
  const episode = data.episodes.find((e) => e.id === str(form, "episodeId"));
  if (!episode) throw new UserFacingError("Choose one of this project's Episodes.");
  return episode;
}

/** The requests asking for the splits of these Scenes (every Scene with long Shots, when none is named). */
function requestsFor(data: ProjectData, episode: Episode, sceneIds: string[] | null, engine: string | null) {
  const look = seriesLook(data);
  const minMs = minPartMsOf(data, episode, engine);
  const shots = episodeShots(data, episode.id);
  const out: Array<{ sceneId: string; text: string; usd: number; paid: boolean; model: string; scopeKind: string }> = [];
  for (const scene of data.scenes
    .filter((s) => s.episodeId === episode.id && (!sceneIds || sceneIds.includes(s.id)))
    .sort((a, b) => a.order - b.order)) {
    const sceneShots = shots.filter((s) => s.sceneId === scene.id);
    const inputs = longShotsOf(data, sceneShots, minMs).map((s) => splitInputOf(data, s, sceneShots));
    for (const batch of splitBatches(scene.id, scene.sceneNumber, look, inputs, minMs)) {
      const { text, count } = splitInstruction(scene.id, scene.sceneNumber, look, batch, minMs);
      const q = quoteShotSplit(episode, scene.id, text, count, data);
      if (!q.ok) throw new UserFacingError(`Scene ${scene.sceneNumber}: ${q.reason}`);
      out.push({ sceneId: scene.id, text, usd: q.usd, paid: q.paid, model: q.model, scopeKind: q.scopeKind! });
    }
  }
  return out;
}

async function suggestSplits_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const episode = episodeOf(data, form);
  const sceneId = str(form, "sceneId");
  const requests = requestsFor(data, episode, sceneId ? [sceneId] : null, str(form, "engine") || null);
  if (requests.length === 0) throw new UserFacingError("There are no long shots to split here.");
  const total = requests.reduce((s, r) => s + r.usd, 0);
  if (requests.some((r) => r.paid)) {
    const c = Number(str(form, "confirmedTotalUsd"));
    if (!str(form, "confirmedTotalUsd") || !Number.isFinite(c) || c + 1e-6 < total)
      throw new UserFacingError("The price changed. Reload the page to see it, then try again.");
  }
  let sent = 0;
  for (const r of requests) {
    const f = new FormData();
    const fields: Record<string, string> = {
      projectSlug: slug,
      episodeId: episode.id,
      preset: "brainstorm",
      scopeKind: r.scopeKind,
      ...(r.scopeKind === "scene" ? { sceneId: r.sceneId } : {}),
      instruction: r.text,
      model: r.model,
      noRedirect: "1",
      ...(r.paid ? { confirmedTotalUsd: r.usd.toFixed(4) } : {}),
    };
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    const res = await askPrism(f);
    if (!res.ok) {
      refresh(slug);
      throw new UserFacingError(sent ? `${sent} of ${requests.length} asked; then: ${res.error}` : res.error);
    }
    sent++;
  }
  refresh(slug);
  return {
    ok: true,
    message: `Prism is planning the cuts (${sent} request${sent === 1 ? "" : "s"}). This page updates when it's done.`,
  };
}

async function applySplits_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const episode = episodeOf(data, form);
  const ticked = new Set(form.getAll("shotId").map(String));
  if (ticked.size === 0) throw new UserFacingError("Tick the shots to split.");
  const requests = await openSplitRequests(data, episode);
  // re-read and re-check every answer against the Shots as they are NOW: the page's copy is never trusted
  const { splits } = plansOf(data, episode, requests);
  const chosen = splits.filter((s) => ticked.has(s.shotId));
  if (chosen.length !== ticked.size)
    throw new UserFacingError(
      "A ticked shot's plan no longer matches it (it changed, or was split already). Reload the page.",
    );
  // one Scene at a time, each split against the Scene as the earlier ones left it
  let shots = data.shots;
  const changed = new Map<string, (typeof shots)[number]>();
  const now = new Date().toISOString();
  let parts = 0;
  for (const split of chosen) {
    const shot = shots.find((s) => s.id === split.shotId)!;
    if (shot.status === "locked") throw new UserFacingError(`${shot.shotCode} is locked. Unlock it first.`);
    const sceneShots = shots.filter((s) => s.sceneId === shot.sceneId);
    const lengths = partLengths(data, shot, split.parts, split.minMs);
    const out = applySplit(shot, split, sceneShots, {
      newId: randomUUID,
      now,
      lengthOf: (p) => lengths[(p.generation.splitFrom?.part ?? 1) - 1] ?? null,
    }).map((s) => shotSchema.parse(s));
    for (const s of out) changed.set(s.id, s);
    const ids = new Set(out.map((s) => s.id));
    shots = [...shots.filter((s) => !ids.has(s.id)), ...out];
    parts += split.parts.length;
  }
  await (await getRepo()).upsertMany(data.project.id, "shots", [...changed.values()]);
  // a request whose every split was applied is used up; others stay for the shots not ticked yet
  const left = new Set(splits.filter((s) => !ticked.has(s.shotId)).map((s) => s.requestId));
  const writing = await getWritingRepo();
  for (const id of new Set(chosen.map((s) => s.requestId)))
    if (!left.has(id)) await writing.rejectProposal(data.project.id, id, now);
  refresh(slug);
  return {
    ok: true,
    message: `${chosen.length} shot${chosen.length === 1 ? "" : "s"} split into ${parts}. Each part needs its own picture (Shots & pictures), then filming.`,
  };
}

/** Put a Scene's split answers away (none is applied). Free. */
async function closeSplits_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  const data = await requireProjectFresh(str(form, "projectSlug"));
  const episode = episodeOf(data, form);
  const ids = new Set(form.getAll("requestId").map(String));
  const writing = await getWritingRepo();
  let n = 0;
  for (const p of await openSplitRequests(data, episode))
    if (ids.has(p.id)) {
      await writing.rejectProposal(data.project.id, p.id, new Date().toISOString());
      n++;
    }
  if (!n) throw new UserFacingError("That suggestion is not here any more.");
  refresh(data.project.slug);
  return { ok: true, message: "Suggestion put away. The shots are unchanged." };
}

export async function suggestSplits(form: FormData): Promise<ActionResult> {
  return runAction(() => suggestSplits_impl(form), { name: "suggestSplits" });
}

export async function applySplits(form: FormData): Promise<ActionResult> {
  return runAction(() => applySplits_impl(form), { name: "applySplits" });
}

export async function closeSplits(form: FormData): Promise<ActionResult> {
  return runAction(() => closeSplits_impl(form), { name: "closeSplits" });
}
