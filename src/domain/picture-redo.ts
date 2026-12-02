import { MAX_CREATOR_DIRECTION } from "./generation/prompt-plan";

/**
 * REDO A SHOT'S PICTURE (docs/redo-pictures.md): the creator names a Shot whose picture is wrong, who in it does not
 * look like themselves, and in their own words what else is wrong. That becomes the new picture's creator direction
 * (an "additional" direction: it never replaces the protected identity, wardrobe and continuity lines).
 */
export const MAX_REDO_NOTE = 300;

const listOf = (names: readonly string[]) =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** The direction a redo is drawn with; null when the creator said nothing about it. */
export function redoDirectionText(names: readonly string[], note: string): string | null {
  const people = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  const said = note.replace(/\s+/g, " ").trim().slice(0, MAX_REDO_NOTE);
  const parts: string[] = [];
  if (people.length)
    parts.push(
      `${listOf(people)} did not look like themselves in the last picture: draw ${
        people.length === 1 ? "this person" : "each of them"
      } exactly as in their own reference pictures (the same face, age, hair, skin tone and build).`,
    );
  if (said) parts.push(`The creator asks: ${said}`);
  if (!parts.length) return null;
  return parts.join(" ").slice(0, MAX_CREATOR_DIRECTION);
}

/** Shot codes typed by the creator ("5B, 13a 13C"), matched to the Episode's Shots; the codes not found are returned. */
export function shotsByCode<T extends { shotCode: string }>(
  shots: readonly T[],
  typed: string,
): { found: T[]; unknown: string[] } {
  const byCode = new Map(shots.map((s) => [s.shotCode.trim().toUpperCase(), s]));
  const found: T[] = [];
  const unknown: string[] = [];
  for (const raw of typed.split(/[\s,;、]+/)) {
    const code = raw.trim().toUpperCase();
    if (!code) continue;
    const shot = byCode.get(code);
    if (!shot) unknown.push(raw.trim());
    else if (!found.includes(shot)) found.push(shot);
  }
  return { found, unknown };
}
