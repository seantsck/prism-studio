import type { Character, DialogueLine, ProjectData } from "./schemas";

/**
 * VOICES FOR EVERY LINE (docs/voices.md): which lines of an episode are spoken, by whom, and what is sent to the voice
 * engine for them. Pure: no storage, no engine.
 */

/** ElevenLabs needs 100 to 1,000 characters of sample text to design a voice. */
export const SAMPLE_TEXT_MIN = 100;
export const SAMPLE_TEXT_MAX = 1_000;
export const VOICE_DESCRIPTION_MAX = 1_000;

const chars = (s: string) => [...s].length;
const clip = (s: string, n: number) => [...s].slice(0, n).join("");

/** The first sentence or two of a text, at most `n` characters (whole sentences when they fit). */
function opening(text: string, n: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (chars(t) <= n) return t;
  const sentences = t.match(/[^.!?。！？]+[.!?。！？]+/g) ?? [];
  let out = "";
  for (const s of sentences) {
    if (chars(out + s) > n) break;
    out += s;
  }
  return (out || clip(t, n)).trim();
}

/**
 * What the voice engine is first told about how a Character sounds, from what the project says about them. The creator
 * edits it before designing. The language follows the lines (Japanese lines: "Speaks natural Japanese").
 */
/**
 * Words that make a voice description read as a child's or a minor's voice. ElevenLabs makes no such voice and turns
 * the description down (`elevenlabs_refused`); a school-age part is voiced by an adult, as anime casting does.
 */
const MINOR_CUES =
  /\b(high[- ]?school(?:er)?s?|junior[- ]high|middle[- ]school|elementary|grade[- ]school|school[- ]?(?:girl|boy|kid)s?|teen(?:s|age|aged|ager|agers)?|adolescen\w*|kids?|child(?:ren|ish)?|little (?:girl|boy)|youthful|minors?|underage|1[0-7][- ]?(?:years?[- ]old|yo|-year-old))\b/i;

/** The description would read as a child's or a minor's voice (see MINOR_CUES). */
export const readsAsMinor = (text: string) => MINOR_CUES.test(text);

/** "woman", "man" or null, from the first word in the text that says which (she/he count). */
function genderOf(text: string): "woman" | "man" | null {
  const w = /\b(woman|women|girl|female|lady|she|her|hers|mother|actress)\b/i.exec(text);
  const m = /\b(man|men|boy|male|gentleman|he|him|his|father)\b/i.exec(text);
  if (w && (!m || w.index < m.index)) return "woman";
  if (m) return "man";
  return null;
}

export function voiceDescriptionFor(
  c: Pick<Character, "name" | "role" | "description" | "personality"> & { physicalDescription?: string },
  language: string,
): string {
  // how they look says who they are (a woman in her 40s, a high-school boy): what a voice engine needs most
  const looks = opening((c.physicalDescription ?? "").replace(/^optional visual design:\s*/i, ""), 200);
  const who = opening(c.description || c.role, 300);
  const manner = opening(c.personality, 240);
  const lang = language.toLowerCase().startsWith("ja")
    ? "Speaks natural, native Japanese."
    : language.toLowerCase().startsWith("en")
      ? "Speaks natural English."
      : "";
  // a school-age part: the adult voice that plays it (as anime casting does), never a child's voice; its looks and
  // its school life say nothing a voice needs
  if (readsAsMinor(`${looks} ${who}`)) {
    const gender = genderOf(`${looks} ${who} ${manner}`);
    return clip(
      [
        `Voice for ${c.name}, a character in an anime series, voiced by an adult voice actor in their early twenties: ${
          gender ? `a young ${gender}'s voice` : "a young adult's voice"
        }, light and lively.`,
        readsAsMinor(manner) ? "" : manner,
        lang,
        "Clear, close-miked dialogue.",
      ]
        .filter(Boolean)
        .join(" "),
      VOICE_DESCRIPTION_MAX,
    );
  }
  return clip(
    [
      `Voice for ${c.name}, a character in an anime series.`,
      looks,
      who,
      manner,
      lang,
      "Clear, close-miked dialogue.",
    ]
      .filter(Boolean)
      .join(" "),
    VOICE_DESCRIPTION_MAX,
  );
}

/**
 * The text a new voice is heard reading: the Character's own lines, in order, until it is long enough (repeated when a
 * small part has too few words), never longer than the engine takes.
 */
export function sampleTextFor(lines: readonly Pick<DialogueLine, "originalText">[]): string | null {
  const texts = lines.map((l) => l.originalText.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (texts.length === 0) return null;
  let out = "";
  for (let i = 0; chars(out) < SAMPLE_TEXT_MIN && i < texts.length * 20; i++) {
    const next = texts[i % texts.length]!;
    const joined = out ? `${out} ${next}` : next;
    if (chars(joined) > SAMPLE_TEXT_MAX) break;
    out = joined;
  }
  if (chars(out) < SAMPLE_TEXT_MIN) return null;
  return out;
}

/** A spoken line of the episode, in the order it is heard. */
export interface EpisodeLine {
  line: DialogueLine;
  sceneNumber: string;
  /** the first shot (in episode order) that carries the line */
  shotCode: string | null;
  /** the lines before and after it in the same scene (context for the engine's delivery), or "" */
  previousText: string;
  nextText: string;
}

/**
 * The lines an episode's shots carry, in scene order then script order, each once. A line no shot carries is not
 * needed yet (it is filmed with no shot), so it is not listed.
 */
export function episodeLines(
  data: Pick<ProjectData, "scenes" | "shots" | "dialogueLines">,
  episodeId: string,
): EpisodeLine[] {
  const scenes = data.scenes.filter((s) => s.episodeId === episodeId).sort((a, b) => a.order - b.order);
  const sceneOrder = new Map(scenes.map((s, i) => [s.id, i]));
  const shotOf = new Map<string, string>();
  const shots = data.shots
    .filter((s) => s.episodeId === episodeId && sceneOrder.has(s.sceneId))
    .sort((a, b) => sceneOrder.get(a.sceneId)! - sceneOrder.get(b.sceneId)! || a.order - b.order);
  for (const s of shots)
    for (const id of s.audio.dialogueLineIds) if (!shotOf.has(id)) shotOf.set(id, s.shotCode);
  const lines = data.dialogueLines
    .filter((l) => l.episodeId === episodeId && shotOf.has(l.id) && sceneOrder.has(l.sceneId))
    .sort((a, b) => sceneOrder.get(a.sceneId)! - sceneOrder.get(b.sceneId)! || a.order - b.order);
  const inScene = new Map<string, DialogueLine[]>();
  for (const l of data.dialogueLines
    .filter((x) => x.episodeId === episodeId)
    .sort((a, b) => a.order - b.order)) {
    const list = inScene.get(l.sceneId) ?? [];
    list.push(l);
    inScene.set(l.sceneId, list);
  }
  const sceneNumber = new Map(scenes.map((s) => [s.id, s.sceneNumber]));
  return lines.map((line) => {
    const around = inScene.get(line.sceneId) ?? [];
    const i = around.findIndex((x) => x.id === line.id);
    return {
      line,
      sceneNumber: sceneNumber.get(line.sceneId) ?? "",
      shotCode: shotOf.get(line.id) ?? null,
      previousText: i > 0 ? clip(around[i - 1]!.originalText.trim(), 400) : "",
      nextText: i >= 0 && i < around.length - 1 ? clip(around[i + 1]!.originalText.trim(), 400) : "",
    };
  });
}

/** What a line says, as it is spoken (the text, trimmed). */
export const spokenText = (line: Pick<DialogueLine, "originalText">) =>
  line.originalText.replace(/\s+/g, " ").trim();

/**
 * Who a voice is for. A named Character has one voice. A part named for what someone is ("Student", "Teammate") is
 * different people in different scenes, so it has one voice per scene of the episode: "Student 1" (scene 2),
 * "Student 2" (scene 10)... The creator can give two of them the same voice.
 */
export interface VoiceSlot {
  key: string;
  characterId: string;
  /** the scene whose speaker this is (an extra), or null (the Character's own voice) */
  sceneId: string | null;
  /** "Yumeko", or "Student 2" */
  label: string;
  /** the scene it speaks in, for an extra */
  sceneNumber: string | null;
  lines: EpisodeLine[];
}

export const slotKey = (characterId: string, sceneId: string | null) =>
  sceneId ? `${characterId}@${sceneId}` : characterId;

/** The voices an episode's lines need, in the order they are first heard. */
export function voiceSlots(
  characters: readonly Pick<Character, "id" | "name">[],
  lines: readonly EpisodeLine[],
  isExtra: (name: string) => boolean,
): VoiceSlot[] {
  const byId = new Map(characters.map((c) => [c.id, c]));
  const slots = new Map<string, VoiceSlot>();
  const numbered = new Map<string, number>();
  for (const l of lines) {
    const c = l.line.characterId ? byId.get(l.line.characterId) : undefined;
    if (!c) continue;
    const extra = isExtra(c.name);
    const key = slotKey(c.id, extra ? l.line.sceneId : null);
    let slot = slots.get(key);
    if (!slot) {
      const n = extra ? (numbered.get(c.id) ?? 0) + 1 : 0;
      if (extra) numbered.set(c.id, n);
      slot = {
        key,
        characterId: c.id,
        sceneId: extra ? l.line.sceneId : null,
        label: extra ? `${c.name} ${n}` : c.name,
        sceneNumber: extra ? l.sceneNumber : null,
        lines: [],
      };
      slots.set(key, slot);
    }
    slot.lines.push(l);
  }
  return [...slots.values()];
}

/** ElevenLabs turned a request down for what it asked for, not for the key (the job's error code). */
export const ELEVENLABS_REFUSED = "elevenlabs_refused";

/**
 * What the creator is told when ElevenLabs turned a voice down (code `elevenlabs_refused`). For a voice description
 * this is most often a voice that would sound like a child or a minor, which ElevenLabs does not make; the worker's
 * log keeps ElevenLabs' own reason.
 */
export function voiceRefusalText(purpose: "design" | "line"): string {
  return purpose === "design"
    ? "ElevenLabs turned this voice description down. It does not make voices that sound like children or minors, and words like “high-school-aged” or “youthful” can read that way. For a school-age part, describe the adult voice that would play it, as anime casting does (for example “a young man in his early twenties, bright and casual”), then design again."
    : "ElevenLabs turned this line down. Check its words, then record it again.";
}
