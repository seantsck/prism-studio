"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { isGenerationSubmitError } from "@/data/generation-repository";
import {
  isLooksRequest,
  isWearsRule,
  lookEvidence,
  looksInstruction,
  parseLookIdeas,
  wearsRule,
} from "@/domain/look-plan";
import { hasStoredImage } from "@/domain/generation/subject-image";
import { userPrice } from "@/domain/pricing/user-price";
import { bibleSchema, lookSchema } from "@/domain/schemas";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { getGenerationRepo } from "./generation";
import { hasOwnPicture, lookPictureInFlight, lookPictureKey, prepareLookPicture } from "./look-pictures";
import { getRepo, requireProjectFresh } from "./repo";
import { quoteLooksPlan } from "./series-start";
import { getWritingRepo } from "./story";
import { askPrism } from "./writing-actions";

/**
 * The Looks page's bulk steps. PLAN: Prism proposes the outfits each character with no Look needs, from where the
 * scripts put them (src/domain/look-plan.ts); the creator edits and ticks them, and applying creates the Looks and
 * writes who wears what where into the Bible's continuity rules. PICTURES: one full-body picture of each Look that has
 * none, each an ordinary generation priced again here; the confirmed total must cover them, or none starts, and the
 * ones that do not fit in the project's free slots are returned as waiting (not started, not charged).
 */

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const now = () => new Date().toISOString();

async function planLooks_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const q = quoteLooksPlan(data, str(form, "model") || null);
  if (!q.ok) throw new UserFacingError(q.reason);
  if (q.paid) {
    const c = Number(str(form, "confirmedTotalUsd"));
    if (!str(form, "confirmedTotalUsd") || !Number.isFinite(c) || c + 1e-9 < q.usd)
      throw new UserFacingError("The price changed. Reload the page to see it, then try again.");
  }
  const first = [...data.episodes].sort((a, b) => a.number - b.number)[0]!;
  const f = new FormData();
  const fields: Record<string, string> = {
    projectSlug: slug,
    episodeId: first.id,
    preset: "brainstorm",
    scopeKind: "episode",
    instruction: looksInstruction(data, lookEvidence(data)).text,
    model: q.model,
    noRedirect: "1",
    withBible: "1",
    ...(q.paid ? { confirmedTotalUsd: q.usd.toFixed(4) } : {}),
  };
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  const r = await askPrism(f);
  if (!r.ok) throw new UserFacingError(r.error);
  revalidatePath(`/projects/${slug}`, "layout");
  return { ok: true, message: "Prism is working out what everyone wears…" };
}

async function proposalOf(projectId: string, id: string) {
  const writing = await getWritingRepo();
  const p = await writing.getProposal(projectId, id);
  if (!p || !isLooksRequest(p.instruction, projectId))
    throw new UserFacingError("That plan is not here any more.");
  return { writing, p };
}

async function applyLooks_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const { writing, p } = await proposalOf(data.project.id, str(form, "proposalId"));
  if (p.status !== "ready" || !p.result) throw new UserFacingError("That plan is not ready.");
  const live = data.characters.filter((c) => !c.trashedAt);
  const plan = parseLookIdeas(p.result.ideas, live);
  const repo = await getRepo();
  const text = (key: string, field: string, fallback: string, max: number) =>
    (form.has(`${field}_${key}`) ? str(form, `${field}_${key}`) : fallback).slice(0, max);

  let created = 0;
  const wears = new Map<string, Array<{ name: string; when: string }>>();
  for (const c of plan.characters) {
    const character = live.find((x) => x.id === c.characterId);
    if (!character) continue;
    const have = new Set(
      data.looks.filter((l) => l.characterId === c.characterId).map((l) => l.name.toLowerCase()),
    );
    for (const [i, planned] of c.looks.entries()) {
      const key = `${c.characterId}:${i}`;
      if (str(form, `use_${key}`) !== "1") continue;
      const name = text(key, "name", planned.name, 80);
      if (!name) throw new UserFacingError("Every look needs a name.");
      if (have.has(name.toLowerCase())) continue;
      have.add(name.toLowerCase());
      await repo.upsert(
        data.project.id,
        "looks",
        lookSchema.parse({
          id: randomUUID(),
          projectId: data.project.id,
          characterId: c.characterId,
          episodeId: null,
          name,
          wardrobe: text(key, "wardrobe", planned.wardrobe, 1200),
          shoes: text(key, "shoes", planned.shoes, 400),
          jewelry: "",
          hair: text(key, "hair", planned.hair, 400),
          makeup: "",
          grooming: "",
          bodyNotes: "",
          accessories: text(key, "accessories", planned.accessories, 400),
          referenceAssetIds: [],
          locked: false,
        }),
      );
      created++;
      wears.set(character.name, [
        ...(wears.get(character.name) ?? []),
        { name, when: text(key, "when", planned.when, 300) },
      ]);
    }
  }
  if (created === 0) throw new UserFacingError("Tick the looks to create.");

  // who wears what where, in the Bible: every later step that reads the Bible knows it
  const rules = [...data.bible.continuityRules];
  for (const [name, looks] of wears) {
    const at = rules.findIndex((r) => isWearsRule(r, name));
    if (at >= 0) rules[at] = wearsRule(name, looks, rules[at]);
    else rules.push(wearsRule(name, looks));
  }
  await repo.saveBible(bibleSchema.parse({ ...data.bible, continuityRules: rules, updatedAt: now() }));
  await writing.rejectProposal(data.project.id, p.id, now());
  revalidatePath(`/projects/${slug}`, "layout");
  return {
    ok: true,
    message: `Created ${created} look${created === 1 ? "" : "s"} for ${wears.size} character${wears.size === 1 ? "" : "s"}. What each one wears where is in the Bible's continuity rules.`,
  };
}

async function discardLooks_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  const data = await requireProjectFresh(str(form, "projectSlug"));
  const { writing, p } = await proposalOf(data.project.id, str(form, "proposalId"));
  await writing.rejectProposal(data.project.id, p.id, now());
  revalidatePath(`/projects/${data.project.slug}`, "layout");
  return { ok: true, message: "Plan discarded." };
}

export async function planLooks(form: FormData): Promise<ActionResult> {
  return runAction(() => planLooks_impl(form), { name: "planLooks" });
}
export async function applyLooks(form: FormData): Promise<ActionResult> {
  return runAction(() => applyLooks_impl(form), { name: "applyLooks" });
}
export async function discardLooks(form: FormData): Promise<ActionResult> {
  return runAction(() => discardLooks_impl(form), { name: "discardLooks" });
}

/** What starting Look pictures says: which started now, and which wait for a free slot (not started, not charged). */
export type LookPicturesResult =
  { ok: true; message: string; started: string[]; waiting: string[] } | Exclude<ActionResult, { ok: true }>;

async function makeLookPictures_impl(form: FormData): Promise<LookPicturesResult> {
  const slug = str(form, "projectSlug");
  const user = await requireUser();
  const data = await requireProjectFresh(slug);
  const ids = [...new Set(str(form, "lookIds").split(",").filter(Boolean))];
  if (ids.length === 0) throw new UserFacingError("Choose which looks to make a picture of.");
  const model = str(form, "model");
  const batch = str(form, "batchId") || randomUUID().replace(/-/g, "").slice(0, 12);
  const userId = user.kind === "supabase" ? user.id : null;
  const generation = await getGenerationRepo();
  const assets = new Map(data.assets.map((a) => [a.id, a]));

  // a Look that got its picture meanwhile, or whose picture is being made, is done with: never made twice
  const todo = [];
  const attemptsOf = new Map<string, Awaited<ReturnType<typeof generation.listSubjectImageAttempts>>>();
  for (const id of ids) {
    const look = data.looks.find((l) => l.id === id);
    if (!look) continue;
    const character = data.characters.find((c) => c.id === look.characterId && !c.trashedAt);
    if (!character) continue;
    if (look.locked)
      throw new UserFacingError(
        `The Look "${look.name}" is locked, so its picture is not made. Unlock it first. Nothing was started.`,
      );
    if (look.referenceAssetIds.some((x) => hasStoredImage(assets.get(x)))) continue;
    if (!attemptsOf.has(character.id))
      attemptsOf.set(
        character.id,
        await generation.listSubjectImageAttempts({ kind: "character", characterId: character.id }),
      );
    if (lookPictureInFlight(look, attemptsOf.get(character.id)!)) continue;
    if (!hasOwnPicture(data, character.id))
      throw new UserFacingError(
        `${character.name} has no reference pictures yet, so a picture of "${look.name}" would not be of them. Make their views on the Characters page first. Nothing was started.`,
      );
    todo.push({ look, character });
  }

  // all prepared before any is queued, so a refusal starts none
  const prepared = [];
  for (const t of todo) {
    const p = await prepareLookPicture(data, t.look, userId, lookPictureKey(batch, t.look.id), model);
    if (!p.prepared.ok)
      throw new UserFacingError(
        `${t.character.name}, ${t.look.name}: ${p.prepared.reasons[0]} Nothing was started.`,
      );
    prepared.push({ ...t, input: p.prepared.input, amount: p.prepared.estimate.amount, paid: p.paid });
  }
  if (prepared.some((p) => p.paid)) {
    const total = prepared.reduce((s, p) => s + (p.paid ? (p.amount ?? NaN) : 0), 0);
    const confirmed = Number(str(form, "confirmedTotalUsd"));
    if (!Number.isFinite(total))
      throw new UserFacingError("The price of these pictures could not be worked out. Nothing was started.");
    if (!str(form, "confirmedTotalUsd") || !Number.isFinite(confirmed) || confirmed + 1e-9 < total)
      throw new UserFacingError(
        `The price is now $${(userPrice(total) ?? 0).toFixed(2)}. Reload the page to see it, then confirm again. Nothing was started.`,
      );
  }

  const started: string[] = [];
  const waiting: string[] = [];
  let held = false;
  for (const p of prepared) {
    if (held) {
      waiting.push(p.look.id);
      continue;
    }
    try {
      await generation.createSubjectImageAttempt(p.input);
      started.push(p.look.id);
    } catch (err) {
      if (!isGenerationSubmitError(err)) throw err;
      // the project's limit on generations running at once: the rest wait for a free slot, nothing is charged for them
      if (err.code === "project_busy" || err.code === "throttled") {
        held = true;
        waiting.push(p.look.id);
        continue;
      }
      throw new UserFacingError(err.message);
    }
  }
  if (started.length) revalidatePath(`/projects/${slug}`, "layout");
  return {
    ok: true,
    started,
    waiting,
    message:
      started.length === 0
        ? waiting.length
          ? "Every slot is busy: the pictures start on their own as slots free up. Nothing is charged until each starts."
          : "Nothing left to make."
        : `Making ${started.length} picture${started.length === 1 ? "" : "s"}.${waiting.length ? ` ${waiting.length} more wait${waiting.length === 1 ? "s" : ""} for a free slot.` : ""}`,
  };
}

export async function makeLookPictures(form: FormData): Promise<LookPicturesResult> {
  return (await runAction(() => makeLookPictures_impl(form), {
    name: "makeLookPictures",
  })) as LookPicturesResult;
}
