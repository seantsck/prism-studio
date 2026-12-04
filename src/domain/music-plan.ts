import { MUSIC_DESCRIPTION_MAX, MUSIC_MAX_MS } from "./music";
import { LIMITS } from "./story/writing";

/**
 * PRISM'S MUSIC SUGGESTION (docs/music.md): Prism reads an episode's script and its scenes (in order, with their
 * lengths) and proposes the music for the whole episode at once: one style for the score, and for each scene whether a
 * new piece starts there (with its mood), the piece before carries on through it, or it has no music. Scenes a piece
 * carries on through become one run (one piece composed for them, playing across their cuts). Nothing is composed or
 * changed until the creator reviews it and presses Compose; the pieces then go through the ordinary music quote.
 */

const MARK = (episodeId: string) => `[music ${episodeId}]`;

/** A writing request that suggests the music of an episode (of this episode, when `episodeId` is given). */
export const isMusicPlanRequest = (instruction: string, episodeId?: string) =>
  /^Suggest the music /.test(instruction) && (episodeId == null || instruction.includes(MARK(episodeId)));

export interface MusicPlanScene {
  id: string;
  /** the scene's number as the creator sees it */
  number: string;
  heading: string;
  /** how long it plays (its clips, else its planned lengths) */
  ms: number;
}

const clock = (ms: number) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * The request: exactly one idea for the style and then one per scene, in order, so the count is known. The script
 * itself is sent with it (the episode is the request's scope), so the scenes are listed by number, place and length.
 */
export function musicPlanInstruction(
  episodeId: string,
  scenes: readonly MusicPlanScene[],
): { text: string; count: number } {
  const n = scenes.length + 1;
  const head = [
    `Suggest the music of this episode ${MARK(episodeId)}. Give exactly ${n} ideas: first one titled "Style", then one per scene below, in the same order, titled "Scene <number>".`,
    "The music is an instrumental score that sits under the dialogue and the scene's own background sound. Score it like an anime series: one piece can carry on across several scenes that share a feeling (it plays straight through their cuts), a new piece starts where the feeling turns, and a quiet scene can have no music at all when the lines and the background are enough. Use silence sparingly.",
    `One piece can last at most ${clock(MUSIC_MAX_MS)}: count the scene lengths, and start a new piece before a run would pass it.`,
    "The Style idea's detail is one line under 300 characters: the instruments and feel of the whole score, so every piece sounds like one soundtrack.",
    "Each scene idea's detail is exactly one line, one of:",
    "Music: new | Mood: what the piece feels like, its instruments and tempo (under 250 characters, never vocals)",
    "Music: continues (the piece from the scene before carries on through this one)",
    "Music: none",
    "The first scene starts a new piece or has none.",
    "",
  ].join("\n");
  for (const withHeading of [true, false]) {
    const text =
      head +
      scenes
        .map((s) => `- Scene ${s.number}${withHeading ? `: ${s.heading}` : ""} (${clock(s.ms)})`)
        .join("\n");
    if (text.length <= LIMITS.instruction) return { text, count: n };
  }
  return { text: "", count: 0 };
}

export interface PlannedPiece {
  /** the scene it starts at */
  fromId: string;
  /** the last scene it is made for, when it carries on past its first */
  throughId: string | null;
  /** the scene numbers it plays under, in order */
  numbers: string[];
  /** its mood: the words it is composed from */
  text: string;
  ms: number;
  /** Prism asked for a longer run than one piece can be: a new piece starts here with the same mood */
  split: boolean;
}

export interface MusicPlan {
  style: string;
  pieces: PlannedPiece[];
  /** scenes Prism left with no music */
  silent: Array<{ id: string; number: string }>;
  /** scenes Prism's answer said nothing usable about (left as they are) */
  unplanned: string[];
}

const clean = (s: string) =>
  s
    .replace(/\*\*|`/g, "")
    .replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "")
    .replace(/\s+/g, " ")
    .trim();

type Said = { kind: "new"; mood: string } | { kind: "continues"; mood: string } | { kind: "none" };

/** One scene's line ("Music: new | Mood: …", "Music: continues", "Music: none") as what it asks for. */
export function parseSceneMusic(detail: string): Said | null {
  const line = clean(detail.split("\n").find((l) => /music\s*:/i.test(l)) ?? detail.split("\n")[0] ?? "");
  if (!line) return null;
  const parts = line.split("|").map((p) => p.trim());
  const what = (/^music\s*:\s*(.*)$/i.exec(parts[0] ?? "")?.[1] ?? parts[0] ?? "").toLowerCase();
  const moodPart = parts.slice(1).find((p) => /^mood\s*:/i.test(p));
  const mood = (moodPart ? moodPart.replace(/^mood\s*:\s*/i, "") : parts.slice(1).join(" "))
    .trim()
    .slice(0, MUSIC_DESCRIPTION_MAX);
  if (/^(none|no music|silen)/.test(what)) return { kind: "none" };
  if (/^(continue|carr|same)/.test(what)) return { kind: "continues", mood };
  if (/^(new|start)/.test(what) || mood) return { kind: "new", mood };
  return null;
}

/**
 * Prism's answer as a plan. A scene whose piece "continues" joins the piece before it (a scene after silence, or the
 * first scene, starts a new one instead); a run never passes the longest piece (a new piece with the same mood starts
 * where it would). Each piece's words end with "No vocals."; a piece with no mood gets the scene's default words.
 */
export function parseMusicPlan(
  ideas: ReadonlyArray<{ title: string; detail: string }>,
  scenes: readonly MusicPlanScene[],
  fallback: (sceneId: string) => string,
): MusicPlan {
  const style = clean(
    ideas
      .find((i) => /^\W*style\b/i.test(i.title))
      ?.detail.split("\n")
      .find((l) => l.trim()) ?? "",
  )
    .replace(/^style\s*:\s*/i, "")
    .slice(0, 300);
  const said = new Map<string, Said>();
  for (const idea of ideas) {
    const number = /scene\s*([0-9A-Za-z]+)/i.exec(idea.title)?.[1];
    const scene = number ? scenes.find((s) => s.number.toLowerCase() === number.toLowerCase()) : null;
    if (!scene || said.has(scene.id)) continue;
    const s = parseSceneMusic(idea.detail);
    if (s) said.set(scene.id, s);
  }
  const words = (mood: string, sceneId: string) => {
    const m = mood.trim();
    if (!m) return fallback(sceneId);
    return /no vocals/i.test(m)
      ? m
      : `${m.replace(/[.\s]+$/, "")}. No vocals.`.slice(0, MUSIC_DESCRIPTION_MAX);
  };
  const pieces: PlannedPiece[] = [];
  const silent: MusicPlan["silent"] = [];
  const unplanned: string[] = [];
  let open = null as PlannedPiece | null;
  let lastMood = "";
  for (const scene of scenes) {
    const s = said.get(scene.id);
    if (!s) {
      unplanned.push(scene.number);
      open = null;
      continue;
    }
    if (s.kind === "none") {
      silent.push({ id: scene.id, number: scene.number });
      open = null;
      continue;
    }
    if (s.kind === "continues" && open && open.ms + scene.ms <= MUSIC_MAX_MS) {
      open.throughId = scene.id;
      open.numbers.push(scene.number);
      open.ms += scene.ms;
      continue;
    }
    const split: boolean = s.kind === "continues" && open !== null;
    const before: PlannedPiece | null = open;
    const mood = s.mood || (s.kind === "continues" ? lastMood : "");
    open = {
      fromId: scene.id,
      throughId: null,
      numbers: [scene.number],
      text: split && before ? before.text : words(mood, scene.id),
      ms: scene.ms,
      split,
    };
    if (s.mood) lastMood = s.mood;
    pieces.push(open);
  }
  return { style, pieces, silent, unplanned };
}
