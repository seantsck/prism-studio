"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { castArtStyle, personKey } from "@/domain/episode-prep";
import { cueOf } from "@/domain/script";
import {
  castGroupId,
  castGroups,
  castInstruction,
  castSides,
  isCastLead,
  isCastRequest,
  isRoleCharacter,
  isRoleName,
  openCastGroups,
  parseCastIdeas,
} from "@/domain/supporting-cast";
import { bibleSchema, characterSchema, sceneSchema, type Character } from "@/domain/schemas";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { keepInLibrary } from "./character-library";
import { saveCharacterWithSize } from "./part-size";
import { getRepo, requireProjectFresh } from "./repo";
import { writeNamesIntoScripts, type CueRename } from "./script-sync";
import { quoteCastPlan } from "./series-start";
import { getWritingRepo } from "./story";
import { setSubjectTrashed } from "./trash";
import { askPrism } from "./writing-actions";

/**
 * Settling the supporting cast of a series (src/domain/supporting-cast.ts): Prism reads every cue that is not a person
 * yet, sorted by Episode and by whose scenes it is in, and says who each one is; the creator reviews the people and
 * which cue is whom, then applies it. Applying:
 *  - makes each new person a supporting Character (drawn in the cast's art style), or, where the creator keeps it,
 *    renames the role Character most of their lines came from ("Teammate" becomes the person, sheet and pictures kept);
 *  - points every line of each cue, in the scenes of that side, at its person;
 *  - writes who they are into the Bible;
 *  - moves a role Character left with no lines to the Trash (kept there for 30 days) when nothing is written about
 *    it and it has no pictures; one with a sheet or pictures stays, with the lines chosen as extras, unless the
 *    creator sends it to the Trash in the review;
 *  - with "write names", makes each of those cues in the scripts its person's name, line by line (a new revision of
 *    each changed Episode); nothing else in the text changes.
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
    instruction: castInstruction(data, openCastGroups(data)).text,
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
  const leads = new Set(live.filter(isCastLead).map((c) => c.id));
  const edited = (key: string, field: string, fallback: string, max: number) =>
    (form.has(`${field}_${key}`) ? str(form, `${field}_${key}`) : fallback).slice(0, max);

  // the people, as the creator edited them
  const people = new Map(
    plan.people.map((x) => [
      x.key,
      {
        name: edited(x.key, "name", x.name, 120),
        who: edited(x.key, "who", x.who, 400),
        look: edited(x.key, "look", x.look, 1200),
      },
    ]),
  );
  const choice = new Map(groups.map((g) => [g.id, str(form, `g_${g.id}`) || "keep"]));
  const used = new Set([...choice.values()].filter((c) => people.has(c)));

  // each used person is: an existing Character of that name, the role Character they take over, or a new Character
  const characterOf = new Map<string, string>();
  const made: string[] = [];
  const renamed: string[] = [];
  const taken = new Set<string>();
  const artStyle = castArtStyle(data);
  for (const key of used) {
    const person = people.get(key)!;
    if (!person.name)
      throw new UserFacingError(
        "Every person needs a name. Name them, or choose someone else for their lines. Nothing was changed.",
      );
    if (isRoleName(person.name))
      throw new UserFacingError(
        `"${person.name}" is a role, not a name. Give them a name, or leave their lines as they are. Nothing was changed.`,
      );
  }
  // someone who takes over a role first: two people given the same name are one, and it is the role that becomes them
  const inOrder = [...used].sort(
    (a, b) => Number(!!str(form, `takes_${b}`)) - Number(!!str(form, `takes_${a}`)),
  );
  for (const key of inOrder) {
    const person = people.get(key)!;
    const same = live.find((c) => personKey(c.name) === personKey(person.name));
    if (same) {
      characterOf.set(key, same.id);
      continue;
    }
    const takes = str(form, `takes_${key}`);
    const role = takes
      ? live.find((c) => c.id === takes && !leads.has(c.id) && isRoleCharacter(c) && !taken.has(c.id))
      : undefined;
    if (role) {
      // the role becomes the person: its sheet and pictures stay, what was empty is filled
      taken.add(role.id);
      const next: Character = characterSchema.parse({
        ...role,
        name: person.name,
        role: role.role.trim() || (person.who.split(/(?<=[.!?])\s/)[0]?.slice(0, 200) ?? ""),
        description: role.description.trim() || person.who,
        physicalDescription: role.physicalDescription.trim() || person.look,
        // a role made by hand has no size of part chosen, which reads as a lead once it has a person's name
        partSize: role.partSize ?? "supporting",
        updatedAt: now(),
      });
      await saveCharacterWithSize(data.project.id, next);
      live[live.indexOf(role)] = next;
      characterOf.set(key, role.id);
      renamed.push(`${role.name} is now ${person.name}`);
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

  // who each group is now (a group left as it is has no entry)
  const target = new Map<string, string | null>();
  for (const g of groups) {
    const c = choice.get(g.id)!;
    if (c === "keep") continue;
    if (c === "extra") target.set(g.id, null);
    else if (c.startsWith("char:") && live.some((x) => x.id === c.slice(5))) target.set(g.id, c.slice(5));
    else if (characterOf.has(c)) target.set(g.id, characterOf.get(c)!);
  }

  const episodes = new Map(data.episodes.map((e) => [e.id, e.number]));
  const sideOf = castSides(data);
  const groupOf = (l: (typeof data.dialogueLines)[number]) =>
    castGroupId(episodes.get(l.episodeId) ?? 0, l.speakerLabel, sideOf(l.sceneId).key);

  // a role every line is taken from goes to the Trash when it is blank (nothing written, no pictures) or the creator
  // chose so; otherwise it stays as it is, and so do its lines chosen as extras (its cue would take them back at the
  // next script sync anyway)
  const has = new Map<string, number>();
  const loses = new Map<string, number>();
  for (const l of data.dialogueLines) {
    if (!l.characterId || leads.has(l.characterId)) continue;
    has.set(l.characterId, (has.get(l.characterId) ?? 0) + 1);
    const id = groupOf(l);
    if (target.has(id) && target.get(id) !== l.characterId)
      loses.set(l.characterId, (loses.get(l.characterId) ?? 0) + 1);
  }
  const isRole = (id: string) => {
    const c = live.find((x) => x.id === id);
    return !!c && !taken.has(id) && !leads.has(id) && isRoleCharacter(c);
  };
  const toTrash = new Set<string>();
  for (const [id, lost] of loses) {
    if (!isRole(id) || lost < (has.get(id) ?? 0)) continue;
    const c = live.find((x) => x.id === id)!;
    const blank =
      !c.description.trim() &&
      !c.physicalDescription.trim() &&
      !data.identityRefs.some((r) => r.characterId === id && r.assetId);
    if (blank || str(form, `trash_${id}`) === "1") toTrash.add(id);
  }

  // every line of each cue, in the scenes of that side, points at its person (or at no one, for an extra)
  const writeNames = str(form, "writeNames") === "1";
  const renames = new Map<string, CueRename[]>();
  const uncued = new Set<string>();
  let unplaced = 0;
  const lostLines = new Set<string>();
  const castOfScene = new Map<string, Set<string>>();
  const extrasKept = new Map<string, number>();
  let linesSet = 0;
  const lines = data.dialogueLines.map((l) => ({ ...l }));
  for (const l of lines) {
    // a lead's own lines are never in a group
    if (l.characterId && leads.has(l.characterId)) continue;
    const id = groupOf(l);
    if (!target.has(id)) continue;
    const to = target.get(id)!;
    if (to === null && l.characterId && isRole(l.characterId) && !toTrash.has(l.characterId)) {
      // an extra's line stays with a role that stays
      extrasKept.set(l.characterId, (extrasKept.get(l.characterId) ?? 0) + 1);
      continue;
    }
    if (l.characterId && l.characterId !== to) lostLines.add(l.characterId);
    if (l.characterId !== to) {
      l.characterId = to;
      await repo.upsert(data.project.id, "dialogueLines", l);
      linesSet++;
    }
    if (!to) continue;
    castOfScene.set(l.sceneId, (castOfScene.get(l.sceneId) ?? new Set()).add(to));
    if (!writeNames) continue;
    // their name in the script, on this line only
    const name = live.find((c) => c.id === to)?.name ?? "";
    const cue = cueOf(name);
    const from = personKey(l.speakerLabel);
    if (!cue) uncued.add(name);
    else if (cue === from) continue;
    else if (!l.sourceStartLine) unplaced++;
    else
      renames.set(l.episodeId, [
        ...(renames.get(l.episodeId) ?? []),
        { line: l.sourceStartLine, from, to: cue },
      ]);
  }
  // each scene lists who is in it: the people added, someone who no longer speaks there removed
  const speaksIn = new Map<string, Set<string>>();
  for (const l of lines)
    if (l.characterId) speaksIn.set(l.sceneId, (speaksIn.get(l.sceneId) ?? new Set()).add(l.characterId));
  for (const s of data.scenes) {
    const add = castOfScene.get(s.id);
    const kept = s.characterIds.filter((c) => !lostLines.has(c) || speaksIn.get(s.id)?.has(c));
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
    if (
      !person.who ||
      !(made.includes(person.name) || renamed.some((r) => r.endsWith(` is now ${person.name}`)))
    )
      continue;
    if (facts.some((f) => f.toLowerCase().startsWith(`${person.name.toLowerCase()}:`))) continue;
    facts.push(`${person.name}: ${person.who}`);
  }
  if (facts.length !== data.bible.canonFacts.length)
    await repo.saveBible(bibleSchema.parse({ ...data.bible, canonFacts: facts, updatedAt: now() }));

  // the roles that go to the Trash (kept there for 30 days), and the ones that stay with no lines left
  const trashed: string[] = [];
  const stayed: string[] = [];
  for (const id of lostLines) {
    if (!isRole(id) || lines.some((l) => l.characterId === id)) continue;
    const name = live.find((x) => x.id === id)!.name;
    if (!toTrash.has(id)) {
      stayed.push(name);
      continue;
    }
    await setSubjectTrashed(data, "character", id, now());
    trashed.push(name);
  }
  const keptExtras = [...extrasKept.entries()].map(
    ([id, n]) =>
      `${n} line${n === 1 ? " chosen as an extra stays" : "s chosen as extras stay"} with ${live.find((x) => x.id === id)!.name}`,
  );

  // their names in the scripts (a new revision of each changed Episode; the previous text stays in its history)
  const written = writeNames ? await writeNamesIntoScripts(slug, renames) : { episodes: 0, cues: 0 };
  // closed last: if writing the scripts stops half way, applying the same plan again finishes it (who is who is
  // already set, so only the cues not yet written change)
  await writing.rejectProposal(data.project.id, p.id, now());
  revalidatePath(`/projects/${slug}`, "layout");
  return {
    ok: true,
    message: [
      made.length ? `Added ${made.join(", ")}.` : "",
      renamed.length ? `${renamed.join("; ")} (sheet and pictures kept).` : "",
      `${linesSet} line${linesSet === 1 ? "" : "s"} now point${linesSet === 1 ? "s" : ""} at the right person.`,
      written.cues
        ? `Their names are in the scripts now (${written.cues} cue${written.cues === 1 ? "" : "s"} in ${written.episodes} episode${written.episodes === 1 ? "" : "s"}; each episode's previous script is in its history).`
        : "",
      trashed.length
        ? `${trashed.join(", ")} had no lines left and went to the Trash (kept there for 30 days).`
        : "",
      stayed.length
        ? `${stayed.join(", ")} ${stayed.length === 1 ? "has" : "have"} no lines left and ${stayed.length === 1 ? "was" : "were"} kept as ${stayed.length === 1 ? "it is" : "they are"} (move ${stayed.length === 1 ? "it" : "them"} to the Trash from ${stayed.length === 1 ? "its page" : "their pages"} if not needed).`
        : "",
      keptExtras.length ? `${keptExtras.join("; ")} (kept, not moved to the Trash).` : "",
      uncued.size
        ? `${[...uncued].join(", ")} could not be written as a cue (a cue is plain Latin letters); rename and write it from the character's page.`
        : "",
      unplaced
        ? `${unplaced} line${unplaced === 1 ? " was" : "s were"} not found in a script, so ${unplaced === 1 ? "its cue is" : "their cues are"} unchanged: open that episode's Script, Save & sync, then write the name from the character's page.`
        : "",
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
