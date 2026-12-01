"use server";

import { revalidatePath } from "next/cache";
import { personKey } from "@/domain/episode-prep";
import { cueOf } from "@/domain/script";
import { runAction, UserFacingError, type ActionResult } from "./action-result";
import { requireUser } from "./auth";
import { requireProjectFresh } from "./repo";
import { writeNamesIntoScripts } from "./script-sync";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();

/**
 * A Character's name written into the scripts: every cue of its lines that is not its name becomes its name
 * ("TEAMMATE" → "KENJI"), in every Episode it speaks in. Each changed Episode gets a new script revision (the previous
 * text stays in its history); only the cues change.
 */
async function writeCharacterNameIntoScripts_impl(form: FormData): Promise<ActionResult> {
  await requireUser();
  const slug = str(form, "projectSlug");
  const data = await requireProjectFresh(slug);
  const c = data.characters.find((x) => x.id === str(form, "characterId") && !x.trashedAt);
  if (!c) throw new UserFacingError("That character is not in this project.");
  const cue = cueOf(c.name);
  if (!cue)
    throw new UserFacingError(
      `"${c.name}" cannot be a cue in a script: use plain Latin letters (a Japanese name in romaji), then try again.`,
    );
  const changes = new Map<string, Map<string, string>>();
  for (const l of data.dialogueLines) {
    if (l.characterId !== c.id) continue;
    const key = personKey(l.speakerLabel);
    if (!key || key === cue) continue;
    const m = changes.get(l.episodeId) ?? new Map<string, string>();
    m.set(key, cue);
    changes.set(l.episodeId, m);
  }
  if (changes.size === 0) return { ok: true, message: `${c.name}'s name is already in the scripts.` };
  const written = await writeNamesIntoScripts(slug, changes);
  revalidatePath(`/projects/${slug}`, "layout");
  return {
    ok: true,
    message: `${cue} is in the scripts now: ${written.cues} cue${written.cues === 1 ? "" : "s"} in ${written.episodes} episode${written.episodes === 1 ? "" : "s"}. Each episode's previous script is in its history.`,
  };
}

export async function writeCharacterNameIntoScripts(form: FormData): Promise<ActionResult> {
  return runAction(() => writeCharacterNameIntoScripts_impl(form), { name: "writeCharacterNameIntoScripts" });
}
