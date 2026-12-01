import type { ActionBlock, DialogueLine, INT_EXT, Scene } from "./schemas";

/**
 * Screenplay-oriented script model (Fountain-lite):
 *
 *   INT. SEDAN - NIGHT            <- scene heading
 *   Action paragraph.             <- action
 *   YUMEKO                        <- character cue (uppercase / Japanese name line)
 *   (quietly)                     <- parenthetical, optional
 *   もう帰りたい……                  <- dialogue
 *   SEAN: Inline cue works too.   <- inline cue
 */

export type ParsedBlock =
  | { kind: "action"; text: string; line: number; endLine: number }
  | { kind: "dialogue"; speaker: string; text: string; parenthetical: string; line: number; endLine: number };

export interface ParsedScene {
  slugline: string;
  intExt: (typeof INT_EXT)[number];
  location: string;
  timeOfDay: string;
  startLine: number;
  endLine: number;
  blocks: ParsedBlock[];
}

const HEADING = /^(INT\/EXT|INT|EXT|I\/E)[.\s]/i;

function parseHeading(raw: string): Pick<ParsedScene, "intExt" | "location" | "timeOfDay"> {
  const m = raw.match(/^(INT\/EXT|INT|EXT|I\/E)[.\s]+(.*)$/i);
  const prefix = (m?.[1] ?? "INT").toUpperCase();
  const rest = (m?.[2] ?? raw).trim();
  const [location, ...tod] = rest.split(/\s+-\s+/);
  return {
    intExt: prefix === "EXT" ? "EXT" : prefix === "INT" ? "INT" : "INT/EXT",
    location: (location ?? "").trim(),
    timeOfDay: tod.join(" - ").trim(),
  };
}

export const isCue = (line: string) =>
  /^[A-Z0-9][A-Z0-9 .'’()\-]{0,38}$/.test(line) && !HEADING.test(line) && /[A-Z]/.test(line);

export function parseScreenplay(text: string): ParsedScene[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const scenes: ParsedScene[] = [];
  let current: ParsedScene | null = null;
  let actionBuf: { text: string[]; line: number; endLine: number } | null = null;

  const flushAction = () => {
    if (current && actionBuf && actionBuf.text.length > 0) {
      current.blocks.push({
        kind: "action",
        text: actionBuf.text.join(" "),
        line: actionBuf.line,
        endLine: actionBuf.endLine,
      });
    }
    actionBuf = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    const lineNo = i + 1;
    if (HEADING.test(raw)) {
      flushAction();
      if (current) current.endLine = lineNo - 1;
      current = { slugline: raw, ...parseHeading(raw), startLine: lineNo, endLine: lineNo, blocks: [] };
      scenes.push(current);
      continue;
    }
    if (!current) continue;
    if (raw === "") {
      flushAction();
      continue;
    }

    const inline = raw.match(/^([^\s:：()]{1,30}(?:\s[A-Z.()']{1,20})?)\s*[:：]\s*(.+)$/);
    if (inline && (isCue(inline[1]) || /^[぀-ヿ一-鿿]/.test(inline[1]))) {
      flushAction();
      current.blocks.push({
        kind: "dialogue",
        speaker: inline[1].trim(),
        text: inline[2].trim(),
        parenthetical: "",
        line: lineNo,
        endLine: lineNo,
      });
      continue;
    }

    const next = lines[i + 1]?.trim() ?? "";
    if (isCue(raw) && next !== "" && !HEADING.test(next)) {
      flushAction();
      let j = i + 1;
      let parenthetical = "";
      if (/^\(.*\)$/.test(lines[j].trim())) {
        parenthetical = lines[j].trim();
        j++;
      }
      const dialogue: string[] = [];
      while (j < lines.length && lines[j].trim() !== "") dialogue.push(lines[j++].trim());
      current.blocks.push({
        kind: "dialogue",
        speaker: raw,
        text: dialogue.join("\n"),
        parenthetical,
        line: lineNo,
        endLine: Math.max(lineNo, j),
      });
      i = j - 1;
      continue;
    }

    if (!actionBuf) actionBuf = { text: [], line: lineNo, endLine: lineNo };
    actionBuf.text.push(raw);
    actionBuf.endLine = lineNo;
  }
  flushAction();
  if (current) (current as ParsedScene).endLine = lines.length;
  return scenes;
}

// ───────────────────────── Stable-ID sync ─────────────────────────

export interface SyncedLine {
  parsed: Extract<ParsedBlock, { kind: "dialogue" }>;
  existingId: string | null;
  /** Locked dialogue keeps its stored text; the script edit is reported, never applied. */
  lockedConflict: { storedText: string; scriptText: string } | null;
}
export interface SyncedAction {
  parsed: Extract<ParsedBlock, { kind: "action" }>;
  existingId: string | null;
}
export interface SyncedScene {
  parsed: ParsedScene;
  existingId: string | null;
  lines: SyncedLine[];
  actions: SyncedAction[];
}
export interface ScriptSyncResult {
  scenes: SyncedScene[];
  removedSceneIds: string[];
  removedLineIds: string[];
  removedActionIds: string[];
  lockedConflicts: Array<{ lineId: string; storedText: string; scriptText: string }>;
}

/**
 * Re-associate parsed script blocks with existing scene/line IDs so IDs stay stable across edits.
 * Scenes match by slugline (then by position); lines match by speaker+text (the speaker with or without its
 * parentheses), then by next unused line of that speaker.
 * Locked lines are never rewritten.
 */
export function syncScript(
  parsed: readonly ParsedScene[],
  existingScenes: readonly Scene[],
  existingLines: readonly DialogueLine[],
  /** the names a stored line answers to (its cue, and the Character it is set to) */
  speakerNameFor: (line: DialogueLine) => string | readonly string[],
  existingActions: readonly ActionBlock[] = [],
): ScriptSyncResult {
  const usedScenes = new Set<string>();
  const usedLines = new Set<string>();
  const usedActions = new Set<string>();
  const lockedConflicts: ScriptSyncResult["lockedConflicts"] = [];

  const scenes = parsed.map<SyncedScene>((p, index) => {
    const bySlug = existingScenes.find(
      (s) => !usedScenes.has(s.id) && s.slugline.toLowerCase() === p.slugline.toLowerCase(),
    );
    const byPos = existingScenes.find((s) => !usedScenes.has(s.id) && s.order === index);
    const match = bySlug ?? byPos ?? null;
    if (match) usedScenes.add(match.id);

    const sceneLines = match
      ? existingLines.filter((l) => l.sceneId === match.id).sort((a, b) => a.order - b.order)
      : [];
    const lines = p.blocks
      .filter((b): b is Extract<ParsedBlock, { kind: "dialogue" }> => b.kind === "dialogue")
      .map<SyncedLine>((b) => {
        const key = b.speaker.toLowerCase();
        const names = (l: DialogueLine) => ([] as string[]).concat(speakerNameFor(l));
        const sameSpeaker = sceneLines.filter(
          (l) => names(l).some((n) => n.toLowerCase() === key) && !usedLines.has(l.id),
        );
        // the same words under the cue's other form are the same line: an extension added or dropped ("SEAN" →
        // "SEAN (V.O.)"), or the cue renamed to its person with its extension kept ("TEAMMATE (O.S.)" → "KENJI (O.S.)")
        const person = cueKey(b.speaker);
        const exact =
          sameSpeaker.find((l) => l.originalText === b.text) ??
          sceneLines.find(
            (l) =>
              !usedLines.has(l.id) && l.originalText === b.text && names(l).some((n) => cueKey(n) === person),
          );
        const positional = sameSpeaker[0];
        const found = exact ?? positional ?? null;
        if (found) usedLines.add(found.id);
        const conflict =
          found && found.locked && found.originalText !== b.text
            ? { storedText: found.originalText, scriptText: b.text }
            : null;
        if (found && conflict) lockedConflicts.push({ lineId: found.id, ...conflict });
        return { parsed: b, existingId: found?.id ?? null, lockedConflict: conflict };
      });
    const sceneActions = match
      ? existingActions.filter((a) => a.sceneId === match.id).sort((a, b) => a.order - b.order)
      : [];
    const actions = p.blocks
      .filter((b): b is Extract<ParsedBlock, { kind: "action" }> => b.kind === "action")
      .map<SyncedAction>((b) => {
        // Same text first (survives reordering), then the next unused block by position.
        const exact = sceneActions.find((a) => !usedActions.has(a.id) && a.text === b.text);
        const positional = sceneActions.find((a) => !usedActions.has(a.id));
        const found = exact ?? positional ?? null;
        if (found) usedActions.add(found.id);
        return { parsed: b, existingId: found?.id ?? null };
      });
    return { parsed: p, existingId: match?.id ?? null, lines, actions };
  });

  return {
    scenes,
    removedSceneIds: existingScenes.filter((s) => !usedScenes.has(s.id)).map((s) => s.id),
    removedLineIds: existingLines.filter((l) => !usedLines.has(l.id)).map((l) => l.id),
    removedActionIds: existingActions.filter((a) => !usedActions.has(a.id)).map((a) => a.id),
    lockedConflicts,
  };
}

/** Render scenes + dialogue back to script text (used for seeds and script regeneration). */
export function renderScreenplay(
  scenes: readonly Scene[],
  actionsByScene: Record<string, string[]>,
  linesByScene: Record<string, Array<{ speaker: string; text: string; parenthetical?: string }>>,
): string {
  return scenes
    .map((s) => {
      const parts = [s.slugline, ""];
      for (const a of actionsByScene[s.id] ?? []) parts.push(a, "");
      for (const l of linesByScene[s.id] ?? []) {
        parts.push(l.speaker);
        if (l.parenthetical) parts.push(l.parenthetical);
        parts.push(l.text, "");
      }
      return parts.join("\n");
    })
    .join("\n");
}

/**
 * A name as a screenplay cue: upper case, without accents or parentheses ("Kōji Mori" → "KOJI MORI"); null when it
 * cannot be one (a cue is Latin letters, digits and a few marks, at most 39 characters).
 */
export function cueOf(name: string): string | null {
  const cue = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
  return cue && isCue(cue) ? cue : null;
}

/** A cue's name without its parentheses, quotes evened, upper case ("Teammate (O.S.)" → "TEAMMATE"). */
export const cueKey = (speaker: string) =>
  speaker
    .replace(/[’‘]/g, "'")
    .replace(/\s*\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();

/**
 * The screenplay with some speakers' cues renamed. `to` says the new name for a dialogue cue, given its name (without
 * its parentheses) and the line it is on: a Map renames every cue of that name, a function can rename one line and
 * leave the same cue elsewhere alone (the same cue can be different people in different scenes). The new name keeps
 * the cue's parentheses ("TEAMMATE (O.S.)" → "KENJI (O.S.)") and its line's indent. Nothing else in the text changes.
 */
export function renameCues(
  text: string,
  to: ReadonlyMap<string, string> | ((cue: string, line: number) => string | undefined),
): { text: string; renamed: number } {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const pick = typeof to === "function" ? to : (cue: string) => to.get(cue);
  let renamed = 0;
  for (const scene of parseScreenplay(text))
    for (const b of scene.blocks) {
      if (b.kind !== "dialogue") continue;
      const name = pick(cueKey(b.speaker), b.line);
      if (!name) continue;
      const i = b.line - 1;
      const line = lines[i] ?? "";
      const at = line.indexOf(b.speaker);
      if (at < 0) continue;
      const base = b.speaker.replace(/\s*\(.*$/, "");
      const next = name + b.speaker.slice(base.length);
      if (next === b.speaker) continue;
      lines[i] = line.slice(0, at) + next + line.slice(at + b.speaker.length);
      renamed++;
    }
  return { text: lines.join("\n"), renamed };
}
