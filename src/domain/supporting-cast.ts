import { partSizeOf } from "./character-ai";
import { personKey, placeKey, titleCase } from "./episode-prep";
import type { ProjectData } from "./schemas";
import { LIMITS } from "./story/writing";

/**
 * Settling the supporting cast of a whole series. A screenplay often names the people around its leads by what they are
 * ("TEAMMATE", "COACH", "GIRL") rather than who they are, and the same cue can be different people in different
 * Episodes (one lead's teammate here, the other lead's there). Each cue of each Episode is one group; Prism reads the
 * evidence of every group (how many lines, which leads share its scenes, where) and says which recurring person it is,
 * or that it is an extra. Nothing changes until the creator reviews and applies it.
 */

export interface CastGroup {
  /** `${episode number}:${cue}` */
  id: string;
  episodeId: string;
  episodeNumber: number;
  /** the cue without its parentheses ("TEAMMATE") */
  cue: string;
  lines: number;
  /** the leads who speak in the same scenes, most shared scenes first */
  with: string[];
  /** where its scenes are, most first */
  places: string[];
  /** the Character its lines are set to now (the most of them), or null */
  characterId: string | null;
}

/** The ids are the creator's request marker: one per project. */
const MARK = (projectId: string) => `[cast ${projectId}]`;

/** A writing request that settles the supporting cast (of this project, when `projectId` is given). */
export const isCastRequest = (instruction: string, projectId?: string) =>
  /^Settle the supporting cast /.test(instruction) &&
  (projectId == null || instruction.includes(MARK(projectId)));

/**
 * Every cue of every Episode that is not a lead or a named person: each with its evidence. A lead is a Character
 * played as one (its size of part); the cues of the leads' own lines, and a cue that is the name of a Character with a
 * sheet, are left alone.
 */
export function castGroups(
  data: Pick<ProjectData, "characters" | "dialogueLines" | "episodes" | "scenes">,
): CastGroup[] {
  const live = data.characters.filter((c) => !c.trashedAt);
  const leads = new Map(live.filter((c) => partSizeOf(c) === "lead").map((c) => [c.id, c]));
  // a cue that is a named person's name is that person, not a generic cue: a lead, or anyone with a sheet ("KENJI");
  // a blank placeholder named like its cue ("Teammate") is still generic
  const named = live.filter(
    (c) => leads.has(c.id) || (c.description ?? "").trim() || (c.physicalDescription ?? "").trim(),
  );
  const leadKeys = new Set(named.map((c) => personKey(c.name)));
  const episodes = new Map(data.episodes.map((e) => [e.id, e]));
  const scenes = new Map(data.scenes.map((s) => [s.id, s]));
  // who of the leads speaks in each scene
  const leadsIn = new Map<string, Set<string>>();
  for (const l of data.dialogueLines)
    if (l.characterId && leads.has(l.characterId))
      leadsIn.set(
        l.sceneId,
        (leadsIn.get(l.sceneId) ?? new Set()).add(leadName(leads.get(l.characterId)!.name)),
      );
  const groups = new Map<string, { g: CastGroup; scenes: Set<string>; chars: Map<string, number> }>();
  for (const l of data.dialogueLines) {
    if (l.characterId && leads.has(l.characterId)) continue;
    const cue = personKey(l.speakerLabel);
    if (!cue || leadKeys.has(cue)) continue;
    const ep = episodes.get(l.episodeId);
    if (!ep) continue;
    const id = `${ep.number}:${cue}`;
    const at = groups.get(id) ?? {
      g: {
        id,
        episodeId: ep.id,
        episodeNumber: ep.number,
        cue,
        lines: 0,
        with: [],
        places: [],
        characterId: null,
      },
      scenes: new Set<string>(),
      chars: new Map<string, number>(),
    };
    at.g.lines++;
    at.scenes.add(l.sceneId);
    if (l.characterId) at.chars.set(l.characterId, (at.chars.get(l.characterId) ?? 0) + 1);
    groups.set(id, at);
  }
  const top = (counts: Map<string, number>) =>
    [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  return [...groups.values()]
    .map(({ g, scenes: in_, chars }) => {
      const withCount = new Map<string, number>();
      const placeCount = new Map<string, number>();
      for (const sid of in_) {
        for (const n of leadsIn.get(sid) ?? []) withCount.set(n, (withCount.get(n) ?? 0) + 1);
        const s = scenes.get(sid);
        const p = s ? placeKey(s.slugline) : "";
        if (p) placeCount.set(p, (placeCount.get(p) ?? 0) + 1);
      }
      return { ...g, with: top(withCount), places: top(placeCount), characterId: top(chars)[0] ?? null };
    })
    .sort((a, b) => a.episodeNumber - b.episodeNumber || b.lines - a.lines);
}

/** "Sean (Slam Dunk style)" → "Sean": the name a lead goes by in the evidence. */
const leadName = (name: string) => name.replace(/\s*\([^)]*\)/g, "").trim();

/** One group as Prism reads it: "E2 TEAMMATE · 35 lines · with Yumeko · at RIVAL HIGH SCHOOL GYM". */
function evidence(g: CastGroup, places: number): string {
  return [
    `E${g.episodeNumber} ${g.cue}`,
    `${g.lines} line${g.lines === 1 ? "" : "s"}`,
    g.with.length ? `with ${g.with.slice(0, 2).join(", ")}` : "with no lead",
    places && g.places.length ? `at ${g.places.slice(0, places).join(", ")}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The request: one idea per group, in order, so the count is known; each says which person the group is. Kept within
 * the request limit by sending fewer places per group when the series is long.
 */
export function castInstruction(
  data: Pick<ProjectData, "project" | "characters" | "bible">,
  groups: readonly CastGroup[],
): string {
  const leads = data.characters
    .filter((c) => !c.trashedAt && partSizeOf(c) === "lead")
    .map((c) => leadName(c.name));
  const named = data.characters.filter((c) => !c.trashedAt && partSizeOf(c) !== "lead").map((c) => c.name);
  const head = [
    `Settle the supporting cast of this series ${MARK(data.project.id)}. Give exactly ${groups.length} ideas, one per line of the list below, in the same order.`,
    "Each line is a cue that speaks in one Episode (E2 = Episode 2), with how many lines it has, which leads share its scenes, and where. The same cue can be different people in different Episodes (one lead's teammate in one, the other lead's in another), and different cues can be the same person.",
    `Leads: ${leads.join(", ") || "none"}.${named.length ? ` Other characters so far: ${named.join(", ")}.` : ""}`,
    "Each idea's title is the line's first part exactly as written (\"E2 TEAMMATE\"). Its detail is three lines:",
    "Person: the recurring person this is, with a real name that fits the story (the SAME name wherever it is the same person; a lead's or another character's name when it is them), or the word extra for a crowd or a one-off",
    "Who: who they are in one sentence (whose side or team, their role)",
    "Look: how they look in one sentence (age, build, hair, clothes)",
    "Keep the recurring cast small: one person per role that recurs. Use the Bible and this Episode's script for what each one is like.",
    "",
  ].join("\n");
  for (const places of [2, 1, 0]) {
    const text = head + groups.map((g) => evidence(g, places)).join("\n");
    if (text.length <= LIMITS.instruction) return text;
  }
  return (head + groups.map((g) => evidence(g, 0)).join("\n")).slice(0, LIMITS.instruction);
}

export interface CastPerson {
  /** personKey of the name */
  key: string;
  name: string;
  who: string;
  look: string;
}

export interface CastPlan {
  people: CastPerson[];
  /** each group's person (its key), or "extra"; a group Prism did not answer is absent */
  assign: Record<string, string>;
}

const EXTRA = /^(an?\s+)?extras?\.?$|^none$|^crowd$/i;
const field = (detail: string, name: string) =>
  new RegExp(`^\\s*${name}\\s*:\\s*(.+)$`, "im").exec(detail)?.[1]?.trim() ?? "";

/** Prism's answer as a plan: the people it names (in order of first appearance) and each group's person. */
export function parseCastIdeas(
  ideas: ReadonlyArray<{ title: string; detail: string }>,
  groups: readonly CastGroup[],
): CastPlan {
  const byTitle = new Map(groups.map((g) => [`E${g.episodeNumber} ${g.cue}`, g]));
  const people = new Map<string, CastPerson>();
  const assign: Record<string, string> = {};
  for (const idea of ideas) {
    const g = byTitle.get(personKey(idea.title).replace(/^E(\d+)\s+/, "E$1 "));
    if (!g || assign[g.id]) continue;
    const name = field(idea.detail, "Person").replace(/[.;]$/, "").slice(0, 80);
    if (!name || EXTRA.test(name)) {
      assign[g.id] = "extra";
      continue;
    }
    const key = personKey(name);
    if (!people.has(key))
      people.set(key, {
        key,
        name: /[a-z]/.test(name) ? name : titleCase(name),
        who: field(idea.detail, "Who").slice(0, 400),
        look: field(idea.detail, "Look").slice(0, 600),
      });
    else {
      // the fullest description of a person wins
      const p = people.get(key)!;
      const who = field(idea.detail, "Who");
      const look = field(idea.detail, "Look");
      if (who.length > p.who.length) p.who = who.slice(0, 400);
      if (look.length > p.look.length) p.look = look.slice(0, 600);
    }
    assign[g.id] = key;
  }
  return { people: [...people.values()], assign };
}
