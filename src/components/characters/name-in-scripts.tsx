"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui";
import { writeCharacterNameIntoScripts } from "@/server/character-name-actions";

/**
 * A Character whose lines are cued by another name in the scripts ("TEAMMATE"): its own name can be written in. Stays
 * mounted after it is written, so what was done is still said once the scripts no longer need it.
 */
export function NameInScripts({
  slug,
  characterId,
  name,
  cue,
  otherCues,
}: {
  slug: string;
  characterId: string;
  name: string;
  /** its name as a cue, or null when it cannot be one */
  cue: string | null;
  otherCues: Array<{ cue: string; episodes: number[] }>;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  if (!otherCues.length && !note) return null;

  const write = async () => {
    if (!cue || busy) return;
    if (
      !window.confirm(
        `Write ${cue} into the scripts in place of ${otherCues.map((x) => x.cue).join(", ")} for ${name}'s lines? Only those cues change; each episode's previous script stays in its history.`,
      )
    )
      return;
    setBusy(true);
    try {
      const form = new FormData();
      form.set("projectSlug", slug);
      form.set("characterId", characterId);
      const r = await writeCharacterNameIntoScripts(form);
      setNote(r.ok ? { ok: true, text: r.message ?? "Done." } : { ok: false, text: r.error });
      if (r.ok) router.refresh();
    } catch {
      setNote({ ok: false, text: "It could not be written right now. Try again." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="border border-line bg-panel px-4 py-3 text-[12.5px]" data-testid="name-in-scripts">
      {otherCues.length ? (
        <>
          <p>
            In the scripts, {name}&apos;s lines are cued{" "}
            {otherCues
              .map((x) => `${x.cue} (episode${x.episodes.length === 1 ? "" : "s"} ${x.episodes.join(", ")})`)
              .join(", ")}
            .
          </p>
          {cue ? (
            <Button
              type="button"
              className="mt-2"
              onClick={() => void write()}
              disabled={busy}
              data-testid="name-in-scripts-write"
            >
              {busy ? "Writing…" : `Write ${cue} into the scripts`}
            </Button>
          ) : (
            <p className="text-muted">
              To write the name into the scripts, give it in plain Latin letters (a Japanese name in romaji).
            </p>
          )}
        </>
      ) : null}
      {note ? (
        <p className={note.ok ? "mt-1 text-pass" : "mt-1 text-fail"} data-testid="name-in-scripts-note">
          {note.text}
        </p>
      ) : null}
    </div>
  );
}
