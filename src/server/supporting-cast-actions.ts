"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { partSizeOf } from "@/domain/character-ai";
import { castArtStyle, personKey } from "@/domain/episode-prep";
import { castGroups, castInstruction, isCastRequest, parseCastIdeas } from "@/domain/supporting-cast";
import { bibleSchema, characterSchema, sceneSchema } from "@/domain/schemas";
import { cueOf } from "@/domain/script";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { keepInLibrary } from "./character-library";
import { saveCharacterWithSize } from "./part-size";
import { getRepo, requireProjectFresh } from "./repo";
import { writeNamesIntoScripts } from "./script-sync";
import { quoteCastPlan } from "./series-start";
import { getWritingRepo } from "./story";
import { setSubjectTrashed } from "./trash";
import { askPrism } from "./writing-actions";

/**
 * Settling the supporting cast of a series (src/domain/supporting-cast.ts): Prism reads every generic cue of every
 * Episode and says who each one is; the creator reviews the people and which cue is whom, then applies it. Applying
 * makes the new people supporting Characters (drawn in the cast's art style), points every line of each cue in each
 * Episode at its person, writes who they are into the Bible, and moves a blank placeholder Character left with no lines
 * to the Trash (it can be restored). With "write names", each cue in the scripts becomes its person's name (a new
 * revision of each changed Episode); nothing else in the text changes.
 */

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const now = () => new Date().toISOString();

async function planCast_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const q = quoteCastPlan(data, str(form, "model") || null);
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
    instruction: castInstruction(data, castGroups(data)),
    model: q.model,
    noRedirect: "1",
    withBible: "1",
    ...(q.paid ? { confirmedTotalUsd: q.usd.toFixed(4) } : {}),
  };
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  const r = await askPrism(f);
  if (!r.ok) throw new UserFacingError(r.error);
  revalidatePath(`/projects/${slug}`, "layout");
  return { ok: true, message: "Prism is sorting out the supporting cast…" };
}

async function proposalOf(projectId: string, id: string) {
  const writing = await getWritingRepo();
  const p = await writing.getProposal(projectId, id);
  if (!p || !isCastRequest(p.instruction, projectId))
    throw new UserFacingError("That cast plan is not here any more.");
  return { writing, p };
}

async function applyCast_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const { writing, p } = await proposalOf(data.project.id, str(form, "proposalId"));
  if (p.status !== "ready" || !p.result) throw new UserFacingError("That cast plan is not ready.");
  const groups = castGroups(data);
  const plan = parseCastIdeas(p.result.ideas, groups);
  const repo = await getRepo();
  const live = data.characters.filter((c) => !c.trashedAt);

  // the people, as the creator edited them; each used one is an existing Character of that name or a new one
  const people = new Map(
    plan.people.map((x) => [
      x.key,
      {
        name: (str(form, `name_${x.key}`) || x.name).slice(0, 120),
        who: str(form, `who_${x.key}`).slice(0, 400),
        look: str(form, `look_${x.key}`).slice(0, 1200),
      },
    ]),
  );
  const choice = new Map(groups.map((g) => [g.id, str(form, `g_${g.id}`) || "keep"]));
  const used = new Set([...choice.values()].filter((c) => people.has(c)));
  const characterOf = new Map<string, string>();
  const made: string[] = [];
  const artStyle = castArtStyle(data);
  for (const key of used) {
    const person = people.get(key)!;
    if (!person.name) throw new UserFacingError("Every person needs a name.");
    const same = live.find((c) => personKey(c.name) === personKey(person.name));
    if (same) {
      characterOf.set(key, same.id);
      continue;
    }
    const character = characterSchema.parse({
      id: randomUUID(),
      projectId: data.project.id,
      name: person.name,
      role: person.who.split(/(?<=[.!?])\s/)[0]?.slice(0, 200) ?? "",
      description: person.who,
      personality: "",
      behaviorNotes: "",
      physicalDescription: person.look,
      continuityRules: [],
      signatureBehavior: "",
      relationshipNotes: "",
      partSize: "supporting",
      ...(artStyle ? { artStyle } : {}),
      createdAt: now(),
      updatedAt: now(),
    });
    await saveCharacterWithSize(data.project.id, character);
    await keepInLibrary(data.project.id, [character.id]);
    live.push(character);
    characterOf.set(key, character.id);
    made.push(person.name);
  }

  // every line of each cue in each Episode points at its person (or at no one, for an extra)
  const target = new Map<string, string | null>();
  for (const g of groups) {
    const c = choice.get(g.id)!;
    if (c === "keep") continue;
    if (c === "extra") target.set(g.id, null);
    else if (c.startsWith("char:") && live.some((x) => x.id === c.slice(5))) target.set(g.id, c.slice(5));
    else if (characterOf.has(c)) target.set(g.id, characterOf.get(c)!);
  }
  const episodes = new Map(data.episodes.map((e) => [e.id, e.number]));
  // a lead's own lines are never in a group (the same cue can be a lead's in one scene and someone else's in another)
  const leads = new Set(live.filter((c) => partSizeOf(c) === "lead").map((c) => c.id));
  const before = new Set<string>();
  const castOfScene = new Map<string, Set<string>>();
  let linesSet = 0;
  const lines = data.dialogueLines.map((l) => ({ ...l }));
  for (const l of lines) {
    const id = `${episodes.get(l.episodeId)}:${personKey(l.speakerLabel)}`;
    if (!target.has(id) || leads.has(l.characterId ?? "")) continue;
    const to = target.get(id)!;
    if (l.characterId) before.add(l.characterId);
    if (l.characterId !== to) {
      l.characterId = to;
      await repo.upsert(data.project.id, "dialogueLines", l);
      linesSet++;
    }
    if (to) castOfScene.set(l.sceneId, (castOfScene.get(l.sceneId) ?? new Set()).add(to));
  }
  // each scene lists who is in it: the new people added, a placeholder that no longer speaks there removed
  const speaksIn = new Map<string, Set<string>>();
  for (const l of lines)
    if (l.characterId) speaksIn.set(l.sceneId, (speaksIn.get(l.sceneId) ?? new Set()).add(l.characterId));
  for (const s of data.scenes) {
    const add = castOfScene.get(s.id);
    const kept = s.characterIds.filter((c) => !before.has(c) || speaksIn.get(s.id)?.has(c));
    const characterIds = [...new Set([...kept, ...(add ?? [])])];
    if (
      characterIds.length === s.characterIds.length &&
      characterIds.every((c) => s.characterIds.includes(c))
    )
      continue;
    await repo.upsert(data.project.id, "scenes", sceneSchema.parse({ ...s, characterIds }));
  }

  // who they are, in the Bible: settled once for every Episode
  const facts = [...data.bible.canonFacts];
  for (const key of used) {
    const person = people.get(key)!;
    if (!person.who) continue;
    if (facts.some((f) => f.toLowerCase().startsWith(`${person.name.toLowerCase()}:`))) continue;
    facts.push(`${person.name}: ${person.who}`);
  }
  if (facts.length !== data.bible.canonFacts.length)
    await repo.saveBible(bibleSchema.parse({ ...data.bible, canonFacts: facts, updatedAt: now() }));

  // a blank placeholder ("Teammate") left with no lines goes to the Trash (it can be restored from there)
  const trashed: string[] = [];
  for (const id of before) {
    const c = live.find((x) => x.id === id);
    if (!c || lines.some((l) => l.characterId === id)) continue;
    const blank =
      !c.description.trim() &&
      !c.physicalDescription.trim() &&
      !data.identityRefs.some((r) => r.characterId === id && r.assetId);
    if (!blank) continue;
    await setSubjectTrashed(data, "character", id, now());
    trashed.push(c.name);
  }
  await writing.rejectProposal(data.project.id, p.id, now());

  // their names in the scripts: each cue becomes the name of the person it is in that Episode (a new revision of each
  // changed Episode; the previous text stays in its history)
  let written = { episodes: 0, cues: 0 };
  const unnamed = new Set<string>();
  if (str(form, "writeNames") === "1") {
    const changes = new Map<string, Map<string, string>>();
    for (const g of groups) {
      const to = target.get(g.id);
      if (!to) continue;
      const name = live.find((c) => c.id === to)?.name ?? "";
      const cue = cueOf(name);
      if (!cue) {
        unnamed.add(name);
        continue;
      }
      if (cue === g.cue) continue;
      const m = changes.get(g.episodeId) ?? new Map<string, string>();
      m.set(g.cue, cue);
      changes.set(g.episodeId, m);
    }
    written = await writeNamesIntoScripts(slug, changes);
  }
  revalidatePath(`/projects/${slug}`, "layout");
  return {
    ok: true,
    message: [
      made.length ? `Added ${made.join(", ")}.` : "",
      `${linesSet} line${linesSet === 1 ? "" : "s"} now point at the right person.`,
      written.cues
        ? `Their names are in the scripts now (${written.cues} cue${written.cues === 1 ? "" : "s"} in ${written.episodes} episode${written.episodes === 1 ? "" : "s"}; each episode's previous script is in its history).`
        : "",
      unnamed.size
        ? `${[...unnamed].join(", ")} could not be written as a cue (a cue is plain Latin letters); rename and write it from the character's page.`
        : "",
      trashed.length ? `${trashed.join(", ")} had no lines left and went to the Trash.` : "",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

async function discardCast_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  const data = await requireProjectFresh(str(form, "projectSlug"));
  const { writing, p } = await proposalOf(data.project.id, str(form, "proposalId"));
  await writing.rejectProposal(data.project.id, p.id, now());
  revalidatePath(`/projects/${data.project.slug}`, "layout");
  return { ok: true, message: "Cast plan discarded." };
}

export async function planCast(form: FormData): Promise<ActionResult> {
  return runAction(() => planCast_impl(form), { name: "planCast" });
}
export async function applyCast(form: FormData): Promise<ActionResult> {
  return runAction(() => applyCast_impl(form), { name: "applyCast" });
}
export async function discardCast(form: FormData): Promise<ActionResult> {
  return runAction(() => discardCast_impl(form), { name: "discardCast" });
}
