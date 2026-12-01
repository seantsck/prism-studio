"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { ActionForm } from "@/components/action-form";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import { personKey, titleCase } from "@/domain/episode-prep";
import { priceText } from "@/domain/pricing/user-price";
import { PERSON_LINES, type CastGroup, type CastPlan } from "@/domain/supporting-cast";
import { applyCast, discardCast, planCast } from "@/server/supporting-cast-actions";

/** A Character of the project, as the cast step needs it. */
export interface CastCharacter {
  id: string;
  name: string;
  /** it stands for a role ("Teammate"), not yet a person */
  role: boolean;
  /** how many reference pictures it has */
  pictures: number;
  /** something is written about it (who it is, or how it looks) */
  sheet: boolean;
  /** how many lines of the scripts are set to it */
  lines: number;
}

/** The sides that are one lead's own scenes ("YUMEKO"; not "SEAN+YUMEKO" or "NONE"). */
const ownSide = (side: string) => side !== "NONE" && !side.includes("+");
const list = (xs: string[]) =>
  xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/**
 * Settling the supporting cast of the whole series: which person each cue that only names a role ("TEAMMATE",
 * "COACH") is, sorted by Episode and by whose scenes it is in (the same cue is often one lead's teammate in one scene
 * and the other lead's in the next). Prism proposes the people and who is whom; the creator edits names and
 * descriptions, changes any match, and applies it. Each line then points at the right person and (when chosen) its cue
 * in the script becomes that person's name.
 */
export function SupportingCastPanel({
  slug,
  groups,
  characters,
  quote,
  request,
}: {
  slug: string;
  groups: CastGroup[];
  /** the project's Characters (live) */
  characters: CastCharacter[];
  quote:
    { ok: true; model: string; label: string; paid: boolean; usd: number } | { ok: false; reason: string };
  /** the newest request, while it is not applied or discarded */
  request: { id: string; status: string; plan: CastPlan | null } | null;
}) {
  const byId = new Map(characters.map((c) => [c.id, c]));
  const [done, setDone] = useState<string | null>(null);
  // a group is settled once its lines point at a person (not at a role, and not at no one)
  const settled = (g: CastGroup) => {
    const c = g.characterId ? byId.get(g.characterId) : undefined;
    return !!c && !c.role;
  };
  const open = groups.filter((g) => !settled(g));
  const people = new Map<string, number[]>();
  for (const g of groups.filter(settled)) {
    const k = `${titleCase(g.cue)} → ${byId.get(g.characterId!)!.name}`;
    people.set(k, [...new Set([...(people.get(k) ?? []), g.episodeNumber])]);
  }
  // the cues still open, across the series: how many Episodes and lines each one has, and whose scenes it is in
  const cues = new Map<string, { episodes: Set<number>; lines: number; sides: Set<string> }>();
  for (const g of open) {
    const c = cues.get(g.cue) ?? { episodes: new Set<number>(), lines: 0, sides: new Set<string>() };
    c.episodes.add(g.episodeNumber);
    c.lines += g.lines;
    if (ownSide(g.side)) c.sides.add(g.sideLabel.replace(/^with /, ""));
    cues.set(g.cue, c);
  }
  const ordered = [...cues.entries()].sort((a, b) => b[1].lines - a[1].lines);
  const summary = ordered.map(
    ([cue, c]) =>
      `${titleCase(cue)} (${c.lines} line${c.lines === 1 ? "" : "s"} in ${c.episodes.size} episode${c.episodes.size === 1 ? "" : "s"})`,
  );
  const split = ordered.filter(([, c]) => c.sides.size > 1);
  // a part too big to be an extra is still open: the step asks to be done. With only small parts left it is a choice
  const pressing = open.some((g) => g.lines >= PERSON_LINES);
  const openEpisodes = new Set(open.map((g) => g.episodeNumber)).size;
  const working = request && (request.status === "queued" || request.status === "running");
  const ready = request && request.status === "ready" && request.plan;
  const failed = request && request.status === "failed";

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="supporting-cast">
      <RefreshWhileActive active={!!working} intervalMs={2500} />
      {done ? (
        <p className="text-pass" data-testid="supporting-cast-done">
          {done}
        </p>
      ) : null}
      {people.size ? (
        <p data-testid="supporting-cast-settled">
          <span className="text-pass">✓ Settled: </span>
          {[...people.entries()].map(([who, eps]) => `${who} (ep ${eps.join(", ")})`).join("; ")}
        </p>
      ) : null}
      {open.length ? (
        <>
          {pressing ? (
            <p className="text-muted">
              The script names these people by what they are, not who they are: {summary.join(", ")}. Settle
              who each one is once, for the whole series, before their pictures and looks are made. A cue left
              to no one is an extra.
            </p>
          ) : (
            <p className="text-muted" data-testid="supporting-cast-small">
              Still named by what they are: {summary.join(", ")}. These are small parts: left like this, one
              with no character is an extra. Ask Prism only if one of them should be a named person.
            </p>
          )}
          {split.length ? (
            <p className="text-warn" data-testid="supporting-cast-split">
              {list(split.map(([cue]) => titleCase(cue)))} {split.length === 1 ? "is" : "are each"} in scenes
              with {list([...split[0]![1].sides])} separately, so {split.length === 1 ? "it is" : "each is"}{" "}
              probably more than one person. The plan sorts {split.length === 1 ? "it" : "them"} by whose
              scenes the lines are in.
            </p>
          ) : null}
        </>
      ) : (
        <p className="text-pass">✓ Everyone who speaks is a named person.</p>
      )}
      {working ? (
        <p className="text-muted" data-testid="supporting-cast-working">
          Prism is going through who speaks in each episode and sorting out who is who…
        </p>
      ) : ready ? (
        <CastReview
          key={request.id}
          slug={slug}
          groups={groups}
          characters={characters}
          plan={request.plan!}
          proposalId={request.id}
          onApplied={setDone}
        />
      ) : open.length ? (
        <>
          {failed ? <p className="text-fail">Prism could not answer last time. Try again.</p> : null}
          {quote.ok ? (
            <ActionForm
              action={planCast}
              quiet
              className="flex flex-wrap items-center gap-2"
              confirmMessage={`Have Prism go through who speaks in the ${openEpisodes} episode${openEpisodes === 1 ? "" : "s"} these people are in and propose who each one is, with ${quote.label} for ${quote.paid ? priceText(quote.usd) : "free"}? Nothing changes until you review and apply it.`}
            >
              <input type="hidden" name="projectSlug" value={slug} />
              <input type="hidden" name="model" value={quote.model} />
              <input type="hidden" name="confirmedTotalUsd" value={quote.usd.toFixed(4)} />
              <Button
                type="submit"
                variant={pressing ? "primary" : undefined}
                data-testid="supporting-cast-plan"
              >
                {pressing ? "Settle the supporting cast with Prism" : "Ask Prism who they are"} ·{" "}
                {quote.paid ? priceText(quote.usd) : "free"}
              </Button>
            </ActionForm>
          ) : (
            <p className="text-muted">{quote.reason}</p>
          )}
        </>
      ) : null}
    </div>
  );
}

function CastReview({
  slug,
  groups,
  characters,
  plan,
  proposalId,
  onApplied,
}: {
  slug: string;
  groups: CastGroup[];
  characters: CastCharacter[];
  plan: CastPlan;
  proposalId: string;
  onApplied: (message: string) => void;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const byId = new Map(characters.map((c) => [c.id, c]));
  const [names, setNames] = useState<Record<string, string>>(
    Object.fromEntries(plan.people.map((p) => [p.key, p.name])),
  );
  const [choice, setChoice] = useState<Record<string, string>>(
    Object.fromEntries(groups.map((g) => [g.id, plan.assign[g.id] ?? "keep"])),
  );
  // a new person who would take over a role's sheet and pictures, and the creator said no
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  // roles left with no lines that the creator sends to the Trash (one with a sheet or pictures stays unless chosen)
  const [toTrash, setToTrash] = useState<Set<string>>(new Set());
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isPerson = (key: string) => plan.people.some((p) => p.key === key);
  // a group's choice: the creator's, else what the plan says, else left as it is
  const chosen = (id: string) => choice[id] ?? plan.assign[id] ?? "keep";
  // a group already set to a person is shown only when this plan says who it is (its name may still need writing)
  const rows = groups.filter((g) => {
    const c = g.characterId ? byId.get(g.characterId) : undefined;
    return !c || c.role || plan.assign[g.id] !== undefined;
  });
  // a Character Prism (or the creator) named is that Character, not a new one ("Sean" is "Sean (Slam Dunk style)")
  const existing = (key: string) => {
    const name = personKey(names[key] ?? "");
    return name ? (characters.find((c) => personKey(c.name) === name) ?? null) : null;
  };
  const groupsOf = (key: string) => groups.filter((g) => chosen(g.id) === key);
  const used = plan.people.filter((p) => groupsOf(p.key).length > 0);

  // the role a new person takes over: the role is mostly theirs (they get more of its lines than anyone), and of the
  // roles that are mostly theirs, the one they get the most lines from. Its sheet and pictures stay with them.
  const claims = new Map<string, Map<string, number>>();
  for (const g of groups) {
    const key = chosen(g.id);
    const role = g.characterId ? byId.get(g.characterId) : undefined;
    if (!role?.role || !isPerson(key)) continue;
    const by = claims.get(role.id) ?? new Map<string, number>();
    by.set(key, (by.get(key) ?? 0) + g.lines);
    claims.set(role.id, by);
  }
  const takeover = new Map<string, { role: CastCharacter; lines: number }>();
  for (const [roleId, by] of claims) {
    const [key, lines] = [...by.entries()].sort((a, b) => b[1] - a[1])[0]!;
    if (existing(key)) continue;
    const had = takeover.get(key);
    if (!had || lines > had.lines) takeover.set(key, { role: byId.get(roleId)!, lines });
  }
  const takes = (key: string) => (fresh.has(key) ? null : (takeover.get(key)?.role ?? null));

  const renamed = used.filter((p) => !existing(p.key) && takes(p.key));
  // new Characters: two people given the same name are one, and none is made for the name a role takes
  const nameOf = (p: { key: string }) => personKey(names[p.key] ?? "");
  const created = used
    .filter((p) => !existing(p.key) && !takes(p.key))
    .filter(
      (p, i, all) =>
        all.findIndex((x) => nameOf(x) === nameOf(p)) === i && !renamed.some((x) => nameOf(x) === nameOf(p)),
    );
  // the Character a choice gives a group's lines to: an id, null for no one (an extra), undefined when left as it is
  const targetOf = (to: string): string | null | undefined =>
    to === "keep"
      ? undefined
      : to === "extra"
        ? null
        : to.startsWith("char:")
          ? to.slice(5)
          : (existing(to)?.id ?? takes(to)?.id ?? `new ${to}`);
  // a role every line is taken from. One with nothing written and no pictures goes to the Trash; one with a sheet
  // or pictures stays (and keeps the lines chosen as extras) unless the creator sends it to the Trash here
  const lostBy = (c: CastCharacter, extrasOnly = false) =>
    groups.reduce((n, g) => {
      const to = targetOf(chosen(g.id));
      const lost = extrasOnly ? to === null : to !== undefined && to !== c.id;
      return n + (lost ? (g.held[c.id] ?? 0) : 0);
    }, 0);
  const leaving = characters.filter((c) => c.role && lostBy(c) > 0 && lostBy(c) >= c.lines);
  // the lines this plan gives to a person
  const moved = groups
    .filter((g) => typeof targetOf(chosen(g.id)) === "string")
    .reduce((n, g) => n + g.lines, 0);
  const blank = (c: CastCharacter) => !c.sheet && !c.pictures;
  const trashing = leaving.filter((c) => blank(c) || toTrash.has(c.id));
  // the name a role goes by once a person takes it over (lines left with the role are that person's then)
  const becomes = (roleId: string) => {
    const p = renamed.find((x) => takes(x.key)!.id === roleId);
    return p ? (names[p.key] ?? "").trim() : "";
  };

  // applied here rather than through a form result: the review is gone once the plan is applied
  const apply = async () => {
    if (!formRef.current || applying) return;
    const writes = formRef.current.querySelector<HTMLInputElement>('input[name="writeNames"]')?.checked;
    if (
      !window.confirm(
        `Apply this cast? ${created.length ? `${created.length} new character${created.length === 1 ? "" : "s"} (${created.map((p) => names[p.key]).join(", ")}), ` : ""}${renamed.length ? `${renamed.map((p) => `${takes(p.key)!.name} becomes ${names[p.key]}`).join(", ")}, ` : ""}${moved} line${moved === 1 ? "" : "s"} pointed at the right person, and who they are written into the Bible.${writes ? " Their names are written into the scripts (only the cues change)." : " The scripts are not changed."}${trashing.length ? ` ${list(trashing.map((c) => c.name))} go${trashing.length === 1 ? "es" : ""} to the Trash (kept there for 30 days).` : ""}`,
      )
    )
      return;
    setApplying(true);
    setError(null);
    try {
      const r = await applyCast(new FormData(formRef.current));
      if (r.ok) {
        onApplied(r.message ?? "Applied.");
        router.refresh();
      } else if (r.reference) {
        // it may have stopped part of the way: what is done stays, and applying again does the rest
        setError(
          `It stopped before it finished (ref ${r.reference}). Anything already applied stays as it is: apply again to finish the rest.`,
        );
        router.refresh();
      } else setError(r.error);
    } catch {
      setError(
        "It stopped before it finished. Anything already applied stays as it is: apply again to finish the rest.",
      );
      router.refresh();
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="space-y-3" data-testid="supporting-cast-review">
      <form
        ref={formRef}
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void apply();
        }}
      >
        <input type="hidden" name="projectSlug" value={slug} />
        <input type="hidden" name="proposalId" value={proposalId} />
        <h3 className="font-medium">The people</h3>
        <ul className="space-y-2">
          {plan.people.map((p) => {
            const mine = groupsOf(p.key);
            const eps = [...new Set(mine.map((g) => g.episodeNumber))].sort((a, b) => a - b);
            const sides = [...new Set(mine.filter((g) => ownSide(g.side)).map((g) => g.sideLabel))];
            const is = existing(p.key);
            const role = takeover.get(p.key)?.role ?? null;
            return (
              <li
                key={p.key}
                className="space-y-1 border border-line p-2"
                data-testid="supporting-cast-person"
                data-key={p.key}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    name={`name_${p.key}`}
                    value={names[p.key] ?? ""}
                    onChange={(e) => setNames((n) => ({ ...n, [p.key]: e.target.value }))}
                    className="w-56"
                    placeholder="Name them"
                    aria-label="Name"
                    data-testid="supporting-cast-name"
                  />
                  <span className="text-muted">
                    {eps.length
                      ? `in episode${eps.length === 1 ? "" : "s"} ${eps.join(", ")}${sides.length ? ` · ${sides.join(", ")}` : ""}`
                      : "not used"}
                    {is
                      ? ` · already ${is.name}: their sheet is kept`
                      : eps.length && !role
                        ? " · a new supporting character"
                        : ""}
                  </span>
                </div>
                {!p.name && eps.length ? (
                  <p className="text-warn">
                    Prism gave no name for a part this big. Name them, or choose someone else for their lines
                    below.
                  </p>
                ) : null}
                {sides.length > 1 ? (
                  <p className="text-warn">
                    In scenes {sides.join(" and ")} separately: one person on both sides? If not, give the
                    lines on one side to someone else below.
                  </p>
                ) : null}
                {role && !is && eps.length ? (
                  <label className="flex items-start gap-2" data-testid="supporting-cast-takes">
                    <input
                      type="checkbox"
                      name={`takes_${p.key}`}
                      value={role.id}
                      checked={!fresh.has(p.key)}
                      onChange={() =>
                        setFresh((f) => {
                          const n = new Set(f);
                          if (n.has(p.key)) n.delete(p.key);
                          else n.add(p.key);
                          return n;
                        })
                      }
                    />
                    <span>
                      {role.name} becomes this person: its description
                      {role.pictures
                        ? ` and ${role.pictures} picture${role.pictures === 1 ? "" : "s"} stay`
                        : " stays"}
                      . Untick to start a new character instead.
                    </span>
                  </label>
                ) : null}
                {/* someone who already has a sheet keeps it; someone with no lines here is not made */}
                {eps.length && !is ? (
                  <>
                    <textarea name={`who_${p.key}`} defaultValue={p.who} rows={2} aria-label="Who they are" />
                    <textarea
                      name={`look_${p.key}`}
                      defaultValue={p.look}
                      rows={2}
                      aria-label="How they look"
                    />
                  </>
                ) : null}
              </li>
            );
          })}
        </ul>
        <h3 className="font-medium">Who is who, episode by episode</h3>
        <table className="w-full text-left">
          <tbody>
            {rows.map((g) => (
              <tr
                key={g.id}
                className="border-t border-line"
                data-testid="supporting-cast-group"
                data-group={g.id}
              >
                <td className="py-1 pr-2 align-top whitespace-nowrap">Ep {g.episodeNumber}</td>
                <td className="py-1 pr-2 align-top">
                  <span className="font-medium">{g.cue}</span>{" "}
                  <span className="text-muted">
                    · {g.sideLabel} · {g.lines} line{g.lines === 1 ? "" : "s"}
                    {g.places.length ? ` · at ${titleCase(g.places[0]!)}` : ""}
                    {g.sample ? ` · “${g.sample}”` : ""}
                  </span>
                </td>
                <td className="py-1 align-top">
                  <select
                    name={`g_${g.id}`}
                    value={chosen(g.id)}
                    onChange={(e) => setChoice((c) => ({ ...c, [g.id]: e.target.value }))}
                    className="w-auto"
                    aria-label={`Who ${g.cue} is in episode ${g.episodeNumber} ${g.sideLabel}`}
                  >
                    {plan.people.map((p) => (
                      <option key={p.key} value={p.key}>
                        {names[p.key]?.trim() || "(not named yet)"}
                      </option>
                    ))}
                    {characters
                      .filter((c) => !plan.people.some((p) => existing(p.key)?.id === c.id))
                      .map((c) => (
                        <option key={c.id} value={`char:${c.id}`}>
                          {c.name}
                        </option>
                      ))}
                    <option value="extra">An extra (no character)</option>
                    <option value="keep">
                      Leave as it is
                      {g.characterId && byId.get(g.characterId)
                        ? ` (${byId.get(g.characterId)!.name}${becomes(g.characterId) ? `, who becomes ${becomes(g.characterId)}` : ""})`
                        : ""}
                    </option>
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            name="writeNames"
            value="1"
            defaultChecked
            data-testid="supporting-cast-write-names"
          />
          <span>
            Write their names into the scripts: each cue becomes the name of the person it is in that scene
            (&quot;TEAMMATE&quot; becomes their name). Only the cues change; each episode&apos;s previous
            script stays in its history.
          </span>
        </label>
        {leaving.map((c) =>
          blank(c) ? (
            <p key={c.id} className="text-muted" data-testid="supporting-cast-leaving" data-role={c.name}>
              {c.name} will have no lines left. Nothing is written about it and it has no pictures, so it goes
              to the Trash (it stays there for 30 days).
            </p>
          ) : (
            <div
              key={c.id}
              className="space-y-1 border border-line p-2"
              data-testid="supporting-cast-leaving"
              data-role={c.name}
            >
              <p className="text-warn">
                {lostBy(c, true)
                  ? `Every line of ${c.name} is given to someone else or made an extra.`
                  : `${c.name} will have no lines left.`}
              </p>
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  name={`trash_${c.id}`}
                  value="1"
                  checked={toTrash.has(c.id)}
                  onChange={() =>
                    setToTrash((t) => {
                      const n = new Set(t);
                      if (n.has(c.id)) n.delete(c.id);
                      else n.add(c.id);
                      return n;
                    })
                  }
                />
                <span>
                  Move {c.name} to the Trash too. It has{" "}
                  {list([
                    ...(c.sheet ? ["a sheet"] : []),
                    ...(c.pictures ? [`${c.pictures} picture${c.pictures === 1 ? "" : "s"}`] : []),
                  ])}
                  ; in the Trash it can be restored for 30 days, then it is deleted for good. Left unticked,{" "}
                  {c.name} stays as it is
                  {lostBy(c, true) ? " and keeps the lines chosen as extras" : ""}.
                </span>
              </label>
            </div>
          ),
        )}
        <Button type="submit" variant="primary" disabled={applying} data-testid="supporting-cast-apply">
          {applying ? "Applying…" : "Apply this cast"}
        </Button>
        {applying ? (
          <p className="text-muted" data-testid="supporting-cast-applying">
            Setting every line and writing the names into each episode’s script. A long series takes about a
            minute: keep this page open.
          </p>
        ) : null}
        {error ? <p className="text-fail">{error}</p> : null}
      </form>
      <ActionForm action={discardCast} quiet className="inline">
        <input type="hidden" name="projectSlug" value={slug} />
        <input type="hidden" name="proposalId" value={proposalId} />
        <Button type="submit" data-testid="supporting-cast-discard">
          Discard
        </Button>
      </ActionForm>
    </div>
  );
}
