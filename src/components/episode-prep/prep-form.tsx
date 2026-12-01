"use client";

import { useState } from "react";
import { ActionForm } from "@/components/action-form";
import { Button } from "@/components/ui";
import type { PrepPerson, PrepPlace } from "@/domain/episode-prep";
import { prepareEpisode } from "@/server/episode-prep-actions";

type Option = { id: string; name: string };

const placeChoiceOf = (p: PrepPlace) =>
  p.suggestion.kind === "location"
    ? `loc:${p.suggestion.id}`
    : p.suggestion.kind === "same"
      ? `same:${p.suggestion.key}`
      : "new";

const personChoiceOf = (p: PrepPerson) =>
  p.suggestion.kind === "character" ? `char:${p.suggestion.id}` : p.suggestion.kind;

/**
 * The places and the people of one Episode, each with what Prism suggests: a Location or Character it already is, the
 * same place as another heading, a new one (named as the creator likes), or an extra. One button applies them all.
 */
export function PrepForm(props: Props & { resetKey: string }) {
  // what the last click did stays on screen when the rows are rebuilt from what is now set
  const [done, setDone] = useState<string | null>(null);
  return (
    <div className="space-y-3">
      <PrepRows key={props.resetKey} {...props} onDone={setDone} />
      {done ? (
        <p className="text-[12.5px] text-pass" role="status" data-testid="prep-done">
          {done}
        </p>
      ) : null}
    </div>
  );
}

interface Props {
  slug: string;
  episodeId: string;
  places: PrepPlace[];
  people: PrepPerson[];
  locations: Option[];
  characters: Option[];
}

function PrepRows({
  slug,
  episodeId,
  places,
  people,
  locations,
  characters,
  onDone,
}: Props & { onDone: (message: string) => void }) {
  const [placeChoice, setPlaceChoice] = useState<string[]>(() => places.map(placeChoiceOf));
  const [personChoice, setPersonChoice] = useState<string[]>(() => people.map(personChoiceOf));
  const newPlaces = placeChoice.filter((c) => c === "new").length;
  const newPeople = personChoice.filter((c) => c === "new").length;
  const set = (list: string[], i: number, v: string) => list.map((x, j) => (j === i ? v : x));

  return (
    <ActionForm
      // told as soon as the action answers: these rows are rebuilt from what is now set, and a result read from the
      // form afterwards can be lost with them
      action={async (form) => {
        const r = await prepareEpisode(form);
        if (r.ok && r.message) onDone(r.message);
        return r;
      }}
      className="space-y-5"
      data-testid="prep-form"
      quiet
    >
      <input type="hidden" name="projectSlug" value={slug} />
      <input type="hidden" name="episodeId" value={episodeId} />

      <section className="space-y-2" data-testid="prep-places">
        <h2 className="text-[14px] font-medium">Places</h2>
        <p className="text-[12px] text-muted">
          Each place the scene headings name. Headings that mean the same place go to one location, so it
          looks the same in every scene. What you choose also applies to this place in the other episodes,
          where nothing is set yet.
        </p>
        {places.length === 0 ? <p className="text-[12.5px] text-muted">No scene headings yet.</p> : null}
        <ul className="divide-y divide-line border border-line">
          {places.map((p, i) => {
            const choice = placeChoice[i]!;
            return (
              <li
                key={p.key}
                className="grid gap-2 px-3 py-2 text-[12.5px] md:grid-cols-[1fr_minmax(260px,360px)]"
                data-testid="prep-place"
                data-key={p.key}
              >
                <div className="min-w-0">
                  <div className="font-medium">
                    {p.key} <span className="font-normal text-faint">{p.intExt}</span>
                  </div>
                  <div className="text-[11.5px] text-muted">
                    {p.scenes.length} scene{p.scenes.length === 1 ? "" : "s"}:{" "}
                    {p.scenes.map((s) => s.sceneNumber).join(", ")}
                    {p.current ? <span className="text-pass"> · set to {p.current.name}</span> : null}
                  </div>
                </div>
                <div className="space-y-1">
                  <input type="hidden" name={`place_key_${i}`} value={p.key} />
                  <select
                    name={`place_choice_${i}`}
                    value={choice}
                    onChange={(e) => setPlaceChoice(set(placeChoice, i, e.target.value))}
                    aria-label={`What ${p.key} is`}
                    className="w-full"
                    data-testid="prep-place-choice"
                  >
                    <option value="new">A new location…</option>
                    {places
                      .filter((o) => o.key !== p.key)
                      .map((o) => (
                        <option key={o.key} value={`same:${o.key}`}>
                          The same place as {o.key}
                        </option>
                      ))}
                    {locations.map((l) => (
                      <option key={l.id} value={`loc:${l.id}`}>
                        {l.name} (a location you have)
                      </option>
                    ))}
                    <option value="skip">Leave it for now</option>
                  </select>
                  {choice === "new" ? (
                    <input
                      name={`place_name_${i}`}
                      defaultValue={p.suggestion.kind === "new" ? p.suggestion.name : p.key}
                      aria-label={`Name of the new location for ${p.key}`}
                      className="w-full"
                      maxLength={120}
                      required
                      data-testid="prep-place-name"
                    />
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      <section className="space-y-2" data-testid="prep-people">
        <h2 className="text-[14px] font-medium">People who speak</h2>
        <p className="text-[12px] text-muted">
          Lines are matched to who says them (&quot;SEAN (CONT&apos;D)&quot; is still Sean). Someone with a
          few lines or in more than one scene is offered as a side character; the rest can stay extras, who
          need no pictures of their own.
        </p>
        {people.length === 0 ? <p className="text-[12.5px] text-muted">No dialogue yet.</p> : null}
        <ul className="divide-y divide-line border border-line">
          {people.map((p, i) => {
            const choice = personChoice[i]!;
            return (
              <li
                key={p.key}
                className="grid gap-2 px-3 py-2 text-[12.5px] md:grid-cols-[1fr_minmax(260px,360px)]"
                data-testid="prep-person"
                data-key={p.key}
              >
                <div className="min-w-0">
                  <div className="font-medium">{p.key}</div>
                  <div className="text-[11.5px] text-muted">
                    {p.lines} line{p.lines === 1 ? "" : "s"} in {p.scenes} scene{p.scenes === 1 ? "" : "s"}
                    {p.current ? <span className="text-pass"> · is {p.current.name}</span> : null}
                  </div>
                </div>
                <div className="space-y-1">
                  <input type="hidden" name={`person_key_${i}`} value={p.key} />
                  <select
                    name={`person_choice_${i}`}
                    value={choice}
                    onChange={(e) => setPersonChoice(set(personChoice, i, e.target.value))}
                    aria-label={`Who ${p.key} is`}
                    className="w-full"
                    data-testid="prep-person-choice"
                  >
                    {characters.map((c) => (
                      <option key={c.id} value={`char:${c.id}`}>
                        {c.name}
                      </option>
                    ))}
                    <option value="new">A new side character…</option>
                    <option value="extra">An extra (no character)</option>
                  </select>
                  {choice === "new" ? (
                    <input
                      name={`person_name_${i}`}
                      defaultValue={p.suggestion.kind === "new" ? p.suggestion.name : p.key}
                      aria-label={`Name of the new character for ${p.key}`}
                      className="w-full"
                      maxLength={120}
                      required
                      data-testid="prep-person-name"
                    />
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      </section>

      <div className={places.length + people.length ? "flex flex-wrap items-center gap-3" : "hidden"}>
        <Button type="submit" variant="primary" data-testid="prep-apply">
          Set up places and people
        </Button>
        <span className="text-[12px] text-muted" data-testid="prep-summary">
          {newPlaces} new location{newPlaces === 1 ? "" : "s"}, {newPeople} new character
          {newPeople === 1 ? "" : "s"} · free, nothing is generated
        </span>
      </div>
    </ActionForm>
  );
}
