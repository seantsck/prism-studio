import { PART_SIZE_LABEL, partSizeOf } from "./character-ai";
import { personKey } from "./episode-prep";
import { headingParts } from "./location-set";
import type { Character, CharacterLook, ProjectData } from "./schemas";
import { LIMITS } from "./story/writing";

/**
 * Planning the Looks of a series from its scripts. A Look is an outfit a character wears in some scenes; a Shot uses
 * the Look its character wears there, so the clothes match from shot to shot. For every character with no Look yet,
 * Prism reads where the scripts put them (the places and parts of places of their scenes) and proposes the fewest
 * outfits that cover those occasions, with the same uniform described the same way for everyone who wears it. Nothing
 * is created until the creator reviews and applies the plan.
 */

/** The most Looks one character is given by a plan. */
export const MAX_PLANNED_LOOKS = 4;
/** The most characters one plan covers (the request has a length limit; the rest are planned by asking again). */
export const MAX_PLANNED_CHARACTERS = 12;

const MARK = (projectId: string) => `[looks ${projectId}]`;

/** A writing request that plans Looks (of this project, when `projectId` is given). */
export const isLooksRequest = (instruction: string, projectId?: string) =>
  /^Plan the looks /.test(instruction) && (projectId == null || instruction.includes(MARK(projectId)));

export interface LookEvidence {
  character: Character;
  lines: number;
  /** where their scenes are set (the place and the part of it, without the time), most scenes first */
  occasions: Array<{ where: string; scenes: number }>;
}

/**
 * The characters a plan covers: everyone in the story (not in the Trash) who has no Look yet and is in at least one
 * scene, leads first, then by how much they speak; each with where the scripts put them.
 */
export function lookEvidence(
  data: Pick<ProjectData, "characters" | "looks" | "dialogueLines" | "scenes">,
): LookEvidence[] {
  const hasLook = new Set(data.looks.map((l) => l.characterId));
  const scenes = new Map(data.scenes.map((s) => [s.id, s]));
  const out: LookEvidence[] = [];
  for (const c of data.characters) {
    if (c.trashedAt || hasLook.has(c.id)) continue;
    const mine = data.dialogueLines.filter((l) => l.characterId === c.id);
    const inScenes = new Set([
      ...mine.map((l) => l.sceneId),
      ...data.scenes.filter((s) => s.characterIds.includes(c.id)).map((s) => s.id),
    ]);
    if (inScenes.size === 0) continue;
    const counts = new Map<string, number>();
    for (const id of inScenes) {
      const s = scenes.get(id);
      if (!s) continue;
      const h = headingParts(s.slugline);
      const where = [h.place, ...h.areas].filter(Boolean).join(" - ");
      if (where) counts.set(where, (counts.get(where) ?? 0) + 1);
    }
    out.push({
      character: c,
      lines: mine.length,
      occasions: [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([where, n]) => ({ where, scenes: n })),
    });
  }
  const rank = (e: LookEvidence) => (partSizeOf(e.character) === "lead" ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || b.lines - a.lines);
}

/** The kind of place an occasion is, roughly: the last word of its place ("COASTAL HIGH SCHOOL GYM" → "GYM"). */
const kindOf = (where: string) =>
  ((where.split(" - ")[0] ?? where).trim().split(/\s+/).pop() ?? "").replace(/^GYMNASIUM$/, "GYM");

/**
 * The occasions sent for a character: the most frequent first, at most two of a kind, so a place seen once or twice
 * (a ferry terminal among forty gym scenes) is not crowded out by the tenth gym. Outfits follow the kinds of place,
 * not how often each one comes up.
 */
export function variedOccasions<T extends { where: string }>(occasions: readonly T[], max: number): T[] {
  const perKind = new Map<string, number>();
  const out: T[] = [];
  for (const o of occasions) {
    if (out.length >= max) break;
    const kind = kindOf(o.where);
    const n = perKind.get(kind) ?? 0;
    if (n >= 2) continue;
    perKind.set(kind, n + 1);
    out.push(o);
  }
  return out;
}

const line = (e: LookEvidence, occasions: number, look: number) =>
  [
    `- ${e.character.name} (${PART_SIZE_LABEL[partSizeOf(e.character)].toLowerCase()})`,
    look && e.character.physicalDescription.trim()
      ? `looks: ${e.character.physicalDescription.replace(/\s+/g, " ").trim().slice(0, look)}`
      : "",
    `scenes at: ${
      // a lead is in more kinds of place than anyone else
      variedOccasions(e.occasions, partSizeOf(e.character) === "lead" ? occasions : Math.ceil(occasions / 2))
        .map((o) => `${o.where} ×${o.scenes}`)
        .join(", ") || "not set"
    }`,
  ]
    .filter(Boolean)
    .join(" · ");

/**
 * The request: one idea per character, in order, so the count is known. Each idea lists that character's Looks, one
 * per line. Kept within the request limit by sending less about each character, then fewer characters; returns the
 * characters it covers.
 */
export function looksInstruction(
  data: Pick<ProjectData, "project">,
  evidence: readonly LookEvidence[],
): { text: string; covered: LookEvidence[] } {
  const head = (n: number) =>
    [
      `Plan the looks (outfits) of this series' characters ${MARK(data.project.id)}. Give exactly ${n} ideas, one per character below, in the same order.`,
      "A Look is an outfit a character wears in some scenes; a shot uses the Look its character wears there, so their clothes match from shot to shot. Give each character only the Looks the scripts need: the fewest that cover the places listed (a lead usually 2 to 4, anyone else 1 or 2).",
      "People on the same team or at the same school wear the same uniform: describe it in the same words (colours, trim, lettering) for each of them, changing only what is theirs (a number, how they wear it). Keep every outfit true to the story's setting and to how the character looks.",
      `Each idea's title is the character's name exactly as written. Its detail is one line per Look (at most ${MAX_PLANNED_LOOKS}), each under 250 characters, in this form:`,
      "Look: short name saying what it is (Game uniform, School uniform, Practice wear, Weekend casual) | Wardrobe: the garments and their colours | Shoes: … | Hair: how the hair is worn with it | Accessories: … or none | When: where and when it is worn",
      "",
    ].join("\n");
  for (let n = Math.min(evidence.length, MAX_PLANNED_CHARACTERS); n >= 1; n--) {
    const covered = evidence.slice(0, n);
    for (const [occasions, look] of [
      [8, 160],
      [6, 100],
      [4, 0],
    ] as const) {
      const text = head(n) + covered.map((e) => line(e, occasions, look)).join("\n");
      if (text.length <= LIMITS.instruction) return { text, covered };
    }
  }
  return { text: head(0), covered: [] };
}

export interface PlannedLook {
  name: string;
  wardrobe: string;
  shoes: string;
  hair: string;
  accessories: string;
  /** where and when it is worn (for the creator, and the Bible's continuity rules) */
  when: string;
}

export interface LooksPlan {
  characters: Array<{ characterId: string; name: string; looks: PlannedLook[] }>;
}

const FIELD: Array<[keyof PlannedLook, RegExp]> = [
  ["wardrobe", /^(wardrobe|outfit|clothes|clothing)$/i],
  ["shoes", /^(shoes|footwear)$/i],
  ["hair", /^hair$/i],
  ["accessories", /^(accessories|accessory)$/i],
  ["when", /^(when|worn|where)$/i],
];
const NONE = /^(none|n\/a|-|—|no accessories)\.?$/i;

/** One "Look: … | Wardrobe: … | …" line as a Look, or null when it is not one. */
export function parseLookLine(raw: string): PlannedLook | null {
  // as models write it: a bullet or a number in front, bold marks around the labels, "Look 2:"
  const text = raw
    .replace(/\*\*|`/g, "")
    .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "")
    .trim();
  const parts = text
    .split("|")
    .map((p) => p.trim())
    .filter(Boolean);
  const first = /^look\s*\d*\s*:\s*(.+)$/i.exec(parts[0] ?? "");
  if (!first) return null;
  const look: PlannedLook = {
    name: first[1]!.replace(/[.;]$/, "").trim().slice(0, 80),
    wardrobe: "",
    shoes: "",
    hair: "",
    accessories: "",
    when: "",
  };
  for (const part of parts.slice(1)) {
    const m = /^([A-Za-z /]+?)\s*:\s*(.*)$/.exec(part);
    if (!m) continue;
    const key = FIELD.find(([, re]) => re.test(m[1]!.trim()))?.[0];
    const value = m[2]!.trim();
    if (!key || look[key] || NONE.test(value)) continue;
    look[key] = value.slice(0, key === "wardrobe" ? 600 : 300);
  }
  return look.name && look.wardrobe ? look : null;
}

/** Prism's answer as a plan: each covered character's Looks (a character it gave none for is left out). */
export function parseLookIdeas(
  ideas: ReadonlyArray<{ title: string; detail: string }>,
  covered: ReadonlyArray<Pick<Character, "id" | "name">>,
): LooksPlan {
  const byName = new Map(covered.map((c) => [personKey(c.name), c]));
  const seen = new Set<string>();
  const characters: LooksPlan["characters"] = [];
  for (const idea of ideas) {
    const c = byName.get(personKey(idea.title));
    if (!c || seen.has(c.id)) continue;
    seen.add(c.id);
    const looks: PlannedLook[] = [];
    for (const raw of idea.detail.split("\n")) {
      const look = parseLookLine(raw);
      if (!look || looks.some((l) => l.name.toLowerCase() === look.name.toLowerCase())) continue;
      looks.push(look);
      if (looks.length === MAX_PLANNED_LOOKS) break;
    }
    if (looks.length) characters.push({ characterId: c.id, name: c.name, looks });
  }
  return { characters };
}

/** The Bible's continuity rule that says what a character wears where ("Yumeko wears: Game uniform (games); …"). */
export function wearsRule(
  name: string,
  looks: ReadonlyArray<Pick<PlannedLook, "name" | "when">>,
  existing?: string,
): string {
  const entries = looks.map((l) => (l.when ? `${l.name} (${l.when.replace(/[.;]$/, "")})` : l.name));
  const before = existing?.replace(/\.$/, "").slice(`${name} wears:`.length).trim();
  return `${name} wears: ${[...(before ? [before] : []), ...entries].join("; ")}.`;
}

/** Whether a continuity rule is that character's "wears" rule. */
export const isWearsRule = (rule: string, name: string) =>
  rule.toLowerCase().startsWith(`${name.toLowerCase()} wears:`);

/** A Look as the plan created it (what is not planned stays empty). */
export const lookFields = (
  l: PlannedLook,
): Pick<CharacterLook, "name" | "wardrobe" | "shoes" | "hair" | "accessories"> => ({
  name: l.name,
  wardrobe: l.wardrobe,
  shoes: l.shoes,
  hair: l.hair,
  accessories: l.accessories,
});
