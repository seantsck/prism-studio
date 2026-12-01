import { personKey, placeKey, titleCase } from "./episode-prep";
import type { Character, ProjectData } from "./schemas";
import { LIMITS } from "./story/writing";

/**
 * Settling the supporting cast of a whole series. A screenplay often names the people around its leads by what they are
 * ("TEAMMATE", "COACH", "GIRL") rather than who they are, and the same cue can be different people: one lead's
 * teammate in one scene, the other lead's in the next, even inside one Episode. So a cue is sorted by Episode AND by
 * whose scenes it is in (its side): each such group is one line of evidence (how many lines, where, what it says), and
 * Prism says which recurring person each group is, or that it is an extra. Nothing changes until the creator reviews
 * and applies it.
 */

/** A cue with at least this many lines in an Episode is a person, never an extra. */
export const PERSON_LINES = 10;

export interface CastGroup {
  /** `${episode number}:${cue}:${side}` */
  id: string;
  episodeId: string;
  episodeNumber: number;
  /** the cue without its parentheses ("TEAMMATE") */
  cue: string;
  /** whose scenes these lines are in: the leads who speak there ("YUMEKO", "SEAN+YUMEKO"), or "NONE" */
  side: string;
  /** the side in words: "with Yumeko", "with Sean and Yumeko", "with no lead" */
  sideLabel: string;
  lines: number;
  /** where its scenes are, most first */
  places: string[];
  /** the Character its lines are set to now (the most of them), or null */
  characterId: string | null;
  /** how many of its lines are set to each Character now (lines set to no one are not counted) */
  held: Record<string, number>;
  /** its first line, shortened (what this person sounds like) */
  sample: string;
}

/** The ids are the creator's request marker: one per project. */
const MARK = (projectId: string) => `[cast ${projectId}]`;

/** A writing request that settles the supporting cast (of this project, when `projectId` is given). */
export const isCastRequest = (instruction: string, projectId?: string) =>
  /^Settle the supporting cast /.test(instruction) &&
  (projectId == null || instruction.includes(MARK(projectId)));

const ROLE_WORDS = new Set(
  (
    "TEAMMATE COACH STUDENT GIRL BOY MAN WOMAN PLAYER GUARD CENTER CENTRE FORWARD CAPTAIN REFEREE UMPIRE ANNOUNCER " +
    "COMMENTATOR TEACHER PROFESSOR PRINCIPAL MOTHER FATHER MOM DAD PARENT GRANDMOTHER GRANDFATHER SISTER BROTHER " +
    "FRIEND CLASSMATE WAITER WAITRESS BARISTA BARTENDER DRIVER REPORTER DOCTOR NURSE OFFICER COP POLICEMAN CLERK " +
    "CASHIER RECEPTIONIST FAN KID CHILD LADY GUY STRANGER NEIGHBOR NEIGHBOUR MANAGER BOSS EMPLOYEE WORKER SECRETARY " +
    "VOICE CROWD EXTRA PASSERBY VENDOR SHOPKEEPER CUSTOMER SERVANT MAID BUTLER SOLDIER PILOT SENIOR JUNIOR FRESHMAN " +
    "SENPAI KOHAI OPPONENT SPECTATOR TRAINER STAFF GUEST HOST BRIDE GROOM PERSON TEEN TEENAGER"
  ).split(" "),
);
/** Words that qualify a role without naming anyone ("ANOTHER TEAMMATE", "OPPOSING GUARD", "HEAD COACH"). */
const QUALIFIERS = new Set(
  (
    "A AN THE ANOTHER OTHER OPPOSING RIVAL HOME AWAY YOUNG OLD OLDER YOUNGER FIRST SECOND THIRD TALL SHORT MALE " +
    "FEMALE TEAM SCHOOL HIGH LOCAL HEAD ASSISTANT"
  ).split(" "),
);
const JA_ROLE =
  /^(コーチ|監督|先生|生徒|少女|少年|男|女|男性|女性|店員|母|父|お母さん|お父さん|チームメイト|審判|実況|観客|友達|友人|部員|キャプテン)[0-9０-９A-Za-zＡ-Ｚ]*$/;

/**
 * Whether a name says what someone is rather than who: "Teammate", "A Teammate", "Sean's Coach", "Opposing Guard". A
 * name with any word that is not a role or a qualifier ("Coach Sato", "Mitsuki Tanaka") is a person's.
 */
export function isRoleName(name: string): boolean {
  const key = personKey(name);
  if (!key) return false;
  if (JA_ROLE.test(name.trim())) return true;
  if (!/[A-Z]/.test(key)) return false;
  const words = key
    .replace(/\b[A-Z0-9]+'S?(?=\s|$)/g, " ")
    .replace(/[^A-Z0-9 ]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !QUALIFIERS.has(w) && !/^\d+$/.test(w));
  return words.every((w) => ROLE_WORDS.has(w) || (w.endsWith("S") && ROLE_WORDS.has(w.slice(0, -1))));
}

/**
 * A lead, for the cast: chosen as one, or (its size of part not chosen, which otherwise reads as a lead) anyone not
 * named by a role word. A "Teammate" made by hand without a size is a role, not a lead.
 */
export const isCastLead = (c: Pick<Character, "name" | "partSize">): boolean =>
  c.partSize === "lead" || (c.partSize == null && !isRoleName(c.name));

/**
 * A Character that stands for a role and is not yet a person: named by a role word (however much is written about it),
 * or a placeholder with nothing written. A lead never is.
 */
export const isRoleCharacter = (
  c: Pick<Character, "name" | "partSize" | "description" | "physicalDescription">,
): boolean =>
  !isCastLead(c) &&
  (isRoleName(c.name) || (!(c.description ?? "").trim() && !(c.physicalDescription ?? "").trim()));

/** "Sean (Slam Dunk style)" → "Sean": the name a lead goes by in the evidence. */
const leadName = (name: string) => name.replace(/\s*\([^)]*\)/g, "").trim();

/** Whose scene each scene is: the leads who speak in it, as a side. */
export function castSides(data: Pick<ProjectData, "characters" | "dialogueLines">) {
  const leads = new Map(
    data.characters.filter((c) => !c.trashedAt && isCastLead(c)).map((c) => [c.id, leadName(c.name)]),
  );
  const leadsIn = new Map<string, Set<string>>();
  for (const l of data.dialogueLines)
    if (l.characterId && leads.has(l.characterId))
      leadsIn.set(l.sceneId, (leadsIn.get(l.sceneId) ?? new Set()).add(leads.get(l.characterId)!));
  return (sceneId: string): { key: string; label: string } => {
    const names = [...(leadsIn.get(sceneId) ?? [])].sort();
    return names.length
      ? { key: names.map((n) => n.toUpperCase()).join("+"), label: `with ${names.join(" and ")}` }
      : { key: "NONE", label: "with no lead" };
  };
}

/** The group a line belongs to (see `castGroups`). */
export const castGroupId = (episodeNumber: number, speakerLabel: string, side: string) =>
  `${episodeNumber}:${personKey(speakerLabel)}:${side}`;

/**
 * Every cue of every Episode that is not a person yet, by whose scenes it is in: each with its evidence. Left alone:
 * the leads' own lines, and a cue that is the name of a lead or of a Character who is a person (not a role).
 */
export function castGroups(
  data: Pick<ProjectData, "characters" | "dialogueLines" | "episodes" | "scenes">,
): CastGroup[] {
  const live = data.characters.filter((c) => !c.trashedAt);
  const leads = new Set(live.filter((c) => isCastLead(c)).map((c) => c.id));
  const personKeys = new Set(live.filter((c) => !isRoleCharacter(c)).map((c) => personKey(c.name)));
  const episodes = new Map(data.episodes.map((e) => [e.id, e]));
  const scenes = new Map(data.scenes.map((s) => [s.id, s]));
  const sideOf = castSides(data);
  const groups = new Map<
    string,
    { g: CastGroup; scenes: Set<string>; chars: Map<string, number>; first: number }
  >();
  for (const l of data.dialogueLines) {
    if (l.characterId && leads.has(l.characterId)) continue;
    const cue = personKey(l.speakerLabel);
    if (!cue || personKeys.has(cue)) continue;
    const ep = episodes.get(l.episodeId);
    if (!ep) continue;
    const side = sideOf(l.sceneId);
    const id = castGroupId(ep.number, l.speakerLabel, side.key);
    const at = groups.get(id) ?? {
      g: {
        id,
        episodeId: ep.id,
        episodeNumber: ep.number,
        cue,
        side: side.key,
        sideLabel: side.label,
        lines: 0,
        places: [],
        characterId: null,
        held: {},
        sample: "",
      },
      scenes: new Set<string>(),
      chars: new Map<string, number>(),
      first: Infinity,
    };
    at.g.lines++;
    at.scenes.add(l.sceneId);
    if (l.characterId) at.chars.set(l.characterId, (at.chars.get(l.characterId) ?? 0) + 1);
    if ((l.order ?? 0) < at.first) {
      at.first = l.order ?? 0;
      at.g.sample = (l.originalText ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    }
    groups.set(id, at);
  }
  const top = (counts: Map<string, number>) =>
    [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  return [...groups.values()]
    .map(({ g, scenes: in_, chars }) => {
      const placeCount = new Map<string, number>();
      for (const sid of in_) {
        const s = scenes.get(sid);
        const p = s ? placeKey(s.slugline) : "";
        if (p) placeCount.set(p, (placeCount.get(p) ?? 0) + 1);
      }
      return {
        ...g,
        places: top(placeCount),
        characterId: top(chars)[0] ?? null,
        held: Object.fromEntries(chars),
      };
    })
    .sort((a, b) => a.episodeNumber - b.episodeNumber || b.lines - a.lines || a.id.localeCompare(b.id));
}

/**
 * The groups still to settle (what Prism is asked about): set to no one, or to a role. A group already set to a person
 * stays in `castGroups` while its cue is not that person's name yet (so the name can still be written), but who it is
 * is not asked again.
 */
export function openCastGroups(
  data: Pick<ProjectData, "characters" | "dialogueLines" | "episodes" | "scenes">,
): CastGroup[] {
  const people = new Set(data.characters.filter((c) => !c.trashedAt && !isRoleCharacter(c)).map((c) => c.id));
  return castGroups(data).filter((g) => !g.characterId || !people.has(g.characterId));
}

/** A group's name in the request and in Prism's answer: "E2 TEAMMATE [with Yumeko]". */
export const castTitle = (g: Pick<CastGroup, "episodeNumber" | "cue" | "sideLabel">) =>
  `E${g.episodeNumber} ${g.cue} [${g.sideLabel}]`;

/** One group as Prism reads it: 'E2 TEAMMATE [with Yumeko] · 35 lines · at RIVAL HIGH SCHOOL GYM · says: "…"'. */
function evidence(g: CastGroup, places: "all" | "big" | "none", samples: boolean): string {
  const big = g.lines >= PERSON_LINES;
  return [
    castTitle(g),
    `${g.lines} line${g.lines === 1 ? "" : "s"}`,
    (places === "all" || (places === "big" && big)) && g.places.length ? `at ${g.places[0]}` : "",
    samples && big && g.sample ? `says: "${g.sample}"` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The request: one idea per group sent, in order, so the count is known; each says which person the group is. Kept
 * within the request limit by sending less about each group (the small parts' places first, what a big part says
 * last), then by leaving out the smallest groups (they stay as they are, for the creator to set); returns the groups
 * sent.
 */
export function castInstruction(
  data: Pick<ProjectData, "project" | "characters">,
  groups: readonly CastGroup[],
): { text: string; sent: CastGroup[] } {
  const live = data.characters.filter((c) => !c.trashedAt);
  const leads = live.filter((c) => isCastLead(c)).map((c) => leadName(c.name));
  const people = live.filter((c) => !isCastLead(c) && !isRoleCharacter(c)).map((c) => c.name);
  const roles = live.filter((c) => !isCastLead(c) && isRoleName(c.name)).map((c) => c.name);
  const head = (n: number) =>
    [
      `Settle the supporting cast of this series ${MARK(data.project.id)}. Give exactly ${n} ideas, one per line of the list below, in the same order.`,
      "Each line is a cue that speaks in one Episode (E2 = Episode 2), in the scenes it shares with the lead in brackets, with how many lines it has there and where. A cue in scenes with one lead only is on that lead's side (their teammate, their coach, their friend); the same cue with another lead is usually a different person, with a different name. Different cues can be the same person.",
      `Leads: ${leads.join(", ") || "none"}.${people.length ? ` Named characters so far: ${people.join(", ")}.` : ""}${roles.length ? ` Roles that are not names yet: ${roles.join(", ")}.` : ""}`,
      "Each idea's title is the line's first part exactly as written (\"E2 TEAMMATE [with Yumeko]\"). Its detail is three lines:",
      `Person: the recurring person this is, with a real name that fits the story: the SAME name wherever it is the same person, a lead's or a named character's name when it is them, never a role word (Teammate, Coach) as the name. A cue with ${PERSON_LINES} or more lines is always a person. Only a crowd, or a one-off with a few lines, is the word extra`,
      "Who: who they are in one sentence (whose side or team, their role)",
      "Look: how they look in one sentence (age, build, hair, clothes)",
      "Keep the recurring cast small: one person per role on each side. Use the Bible and this Episode's script for what each one is like.",
      "",
    ].join("\n");
  const build = (sent: readonly CastGroup[], places: "all" | "big" | "none", samples: boolean) =>
    head(sent.length) + sent.map((g) => evidence(g, places, samples)).join("\n");
  // what a big part says tells more about who it is than where a small one stands
  for (const [places, samples] of [
    ["all", true],
    ["big", true],
    ["all", false],
    ["none", true],
    ["none", false],
  ] as const) {
    const text = build(groups, places, samples);
    if (text.length <= LIMITS.instruction) return { text, sent: [...groups] };
  }
  // still too long: the smallest groups are left out, one at a time
  const bySize = [...groups].sort((a, b) => a.lines - b.lines);
  const out = new Set<string>();
  for (const g of bySize) {
    out.add(g.id);
    const sent = groups.filter((x) => !out.has(x.id));
    const text = build(sent, "none", false);
    if (text.length <= LIMITS.instruction) return { text, sent };
  }
  return { text: head(0), sent: [] };
}

export interface CastPerson {
  /** personKey of the name; an unnamed person's is made from its group */
  key: string;
  /** "" when Prism gave no usable name (the creator names them) */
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
  // spaces only around the colon: an empty field must not swallow the next line
  new RegExp(`^[ \\t]*(?:\\*\\*)?${name}(?:\\*\\*)?[ \\t]*:[ \\t]*(?:\\*\\*)?[ \\t]*(.+)$`, "im")
    .exec(detail)?.[1]
    ?.replace(/\*\*/g, "")
    .trim() ?? "";
/**
 * A title as written or as echoed: brackets or parentheses, case and spacing do not matter, nor does a list number
 * in front ("3. E2 TEAMMATE [with Yumeko]") or the rest of the evidence line after it (" · 35 lines · …").
 */
const titleKey = (s: string) =>
  (s.split(" · ")[0] ?? "")
    .replace(/^\s*(?:\d+[.)]|[-*•])\s+/, "")
    .replace(/[’‘]/g, "'")
    .replace(/[[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();

/**
 * Prism's answer as a plan: the people it names (in order of first appearance) and each group's person. A group too
 * big to be an extra that got no usable name (none, "extra", or a role word) becomes an unnamed person for the creator
 * to name.
 */
export function parseCastIdeas(
  ideas: ReadonlyArray<{ title: string; detail: string }>,
  groups: readonly CastGroup[],
): CastPlan {
  const byTitle = new Map(groups.map((g) => [titleKey(castTitle(g)), g]));
  const people = new Map<string, CastPerson>();
  const assign: Record<string, string> = {};
  for (const idea of ideas) {
    const g = byTitle.get(titleKey(idea.title));
    if (!g || assign[g.id]) continue;
    const said = field(idea.detail, "Person").replace(/[.;]$/, "").slice(0, 80);
    const who = field(idea.detail, "Who").slice(0, 400);
    const look = field(idea.detail, "Look").slice(0, 600);
    const usable = !!said && !EXTRA.test(said) && !isRoleName(said);
    if (!usable && g.lines < PERSON_LINES) {
      assign[g.id] = "extra";
      continue;
    }
    const name = usable ? (/[a-z]/.test(said) ? said : titleCase(said)) : "";
    const key = usable ? personKey(name) : `UNNAMED ${g.id}`;
    const p = people.get(key);
    if (!p) people.set(key, { key, name, who, look });
    else {
      // the fullest description of a person wins
      if (who.length > p.who.length) p.who = who;
      if (look.length > p.look.length) p.look = look;
    }
    assign[g.id] = key;
  }
  return { people: [...people.values()], assign };
}
