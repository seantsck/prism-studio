"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { ActionForm } from "@/components/action-form";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import { personKey, titleCase } from "@/domain/episode-prep";
import { priceText } from "@/domain/pricing/user-price";
import type { CastGroup, CastPlan } from "@/domain/supporting-cast";
import { applyCast, discardCast, planCast } from "@/server/supporting-cast-actions";

/**
 * Settling the supporting cast of the whole series: which person each generic cue ("TEAMMATE", "COACH") is in each
 * Episode. Prism proposes the people and who is whom; the creator edits names and descriptions, changes any match, and
 * applies it. Each line points at the right person, and (when chosen) each cue in the scripts becomes that person's name.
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
  /** the project's Characters (live), to choose from */
  characters: Array<{ id: string; name: string }>;
  quote:
    { ok: true; model: string; label: string; paid: boolean; usd: number } | { ok: false; reason: string };
  /** the newest request, while it is not applied or discarded */
  request: { id: string; status: string; plan: CastPlan | null } | null;
}) {
  const nameOf = (id: string | null) => (id ? (characters.find((c) => c.id === id)?.name ?? null) : null);
  const [done, setDone] = useState<string | null>(null);
  // a cue is settled once its lines point at a named person (not a placeholder named like the cue)
  const settled = (g: CastGroup) => {
    const n = nameOf(g.characterId);
    return !!n && personKey(n) !== g.cue;
  };
  const open = groups.filter((g) => !settled(g));
  const people = new Map<string, number[]>();
  for (const g of groups.filter(settled)) {
    const k = `${titleCase(g.cue)} → ${nameOf(g.characterId)}`;
    people.set(k, [...(people.get(k) ?? []), g.episodeNumber]);
  }
  // the cues still open, across the series: how many Episodes and lines each one has
  const cues = new Map<string, { episodes: number; lines: number }>();
  for (const g of open) {
    const c = cues.get(g.cue) ?? { episodes: 0, lines: 0 };
    cues.set(g.cue, { episodes: c.episodes + 1, lines: c.lines + g.lines });
  }
  const summary = [...cues.entries()]
    .sort((a, b) => b[1].lines - a[1].lines)
    .map(
      ([cue, c]) =>
        `${titleCase(cue)} (${c.lines} line${c.lines === 1 ? "" : "s"} in ${c.episodes} episode${c.episodes === 1 ? "" : "s"})`,
    );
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
        <p className="text-muted">
          The script names these people by what they are, not who they are: {summary.join(", ")}. The same cue
          can be a different person in another episode (one lead&apos;s teammate here, the other&apos;s
          there). Settle who each one is once, for the whole series, before their pictures are made. A cue
          left to no one is an extra.
        </p>
      ) : (
        <p className="text-pass">✓ Everyone who speaks is a named person.</p>
      )}
      {working ? (
        <p className="text-muted" data-testid="supporting-cast-working">
          Prism is going through who speaks in each episode and sorting out who is who…
        </p>
      ) : ready ? (
        <CastReview
          slug={slug}
          groups={groups}
          characters={characters}
          plan={request.plan!}
          proposalId={request.id}
          nameOf={nameOf}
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
              confirmMessage={`Have Prism go through who speaks in all ${new Set(groups.map((g) => g.episodeNumber)).size} episodes and propose the supporting cast with ${quote.label} for ${quote.paid ? priceText(quote.usd) : "free"}? Nothing changes until you review and apply it.`}
            >
              <input type="hidden" name="projectSlug" value={slug} />
              <input type="hidden" name="model" value={quote.model} />
              <input type="hidden" name="confirmedTotalUsd" value={quote.usd.toFixed(4)} />
              <Button type="submit" variant="primary" data-testid="supporting-cast-plan">
                Settle the supporting cast with Prism · {quote.paid ? priceText(quote.usd) : "free"}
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
  nameOf,
  onApplied,
}: {
  slug: string;
  groups: CastGroup[];
  characters: Array<{ id: string; name: string }>;
  plan: CastPlan;
  proposalId: string;
  nameOf: (id: string | null) => string | null;
  onApplied: (message: string) => void;
}) {
  const [names, setNames] = useState<Record<string, string>>(
    Object.fromEntries(plan.people.map((p) => [p.key, p.name])),
  );
  const [choice, setChoice] = useState<Record<string, string>>(
    Object.fromEntries(groups.map((g) => [g.id, plan.assign[g.id] ?? "keep"])),
  );
  // an existing Character Prism named is that Character, not a new one
  const existing = (key: string) =>
    characters.find((c) => c.name.toLowerCase() === (names[key] ?? "").trim().toLowerCase()) ?? null;
  const used = plan.people.filter((p) => Object.values(choice).includes(p.key));
  const fresh = used.filter((p) => !existing(p.key));
  const moved = groups.filter((g) => choice[g.id] !== "keep").reduce((s, g) => s + g.lines, 0);
  const episodesOf = (key: string) =>
    [...new Set(groups.filter((g) => choice[g.id] === key).map((g) => g.episodeNumber))].sort(
      (a, b) => a - b,
    );

  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // applied here rather than through a form result: the review is gone once the plan is applied
  const apply = async () => {
    if (!formRef.current || applying) return;
    if (
      !window.confirm(
        `Apply this cast? ${fresh.length ? `${fresh.length} new character${fresh.length === 1 ? "" : "s"} (${fresh.map((p) => names[p.key]).join(", ")}), ` : ""}${moved} line${moved === 1 ? "" : "s"} pointed at the right person, and who they are written into the Bible.${formRef.current?.querySelector<HTMLInputElement>('input[name="writeNames"]')?.checked ? " Their names are written into the scripts (only the cues change)." : " The scripts are not changed."}`,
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
      } else setError(r.error);
    } catch {
      setError("It could not be applied right now. Try again.");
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
            const eps = episodesOf(p.key);
            const is = existing(p.key);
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
                    aria-label="Name"
                    data-testid="supporting-cast-name"
                  />
                  <span className="text-muted">
                    {eps.length ? `in episode${eps.length === 1 ? "" : "s"} ${eps.join(", ")}` : "not used"}
                    {is
                      ? ` · already ${is.name}: their sheet is kept`
                      : eps.length
                        ? " · a new supporting character"
                        : ""}
                  </span>
                </div>
                <textarea name={`who_${p.key}`} defaultValue={p.who} rows={2} aria-label="Who they are" />
                <textarea name={`look_${p.key}`} defaultValue={p.look} rows={2} aria-label="How they look" />
              </li>
            );
          })}
        </ul>
        <h3 className="font-medium">Who is who, episode by episode</h3>
        <table className="w-full text-left">
          <tbody>
            {groups.map((g) => (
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
                    · {g.lines} line{g.lines === 1 ? "" : "s"}
                    {g.with.length ? ` · with ${g.with.join(", ")}` : ""}
                    {g.places.length ? ` · at ${titleCase(g.places[0]!)}` : ""}
                  </span>
                </td>
                <td className="py-1 align-top">
                  <select
                    name={`g_${g.id}`}
                    value={choice[g.id]}
                    onChange={(e) => setChoice((c) => ({ ...c, [g.id]: e.target.value }))}
                    className="w-auto"
                    aria-label={`Who ${g.cue} is in episode ${g.episodeNumber}`}
                  >
                    {plan.people.map((p) => (
                      <option key={p.key} value={p.key}>
                        {names[p.key] || p.name}
                      </option>
                    ))}
                    {characters
                      .filter(
                        (c) =>
                          !plan.people.some(
                            (p) => (names[p.key] ?? "").toLowerCase() === c.name.toLowerCase(),
                          ),
                      )
                      .map((c) => (
                        <option key={c.id} value={`char:${c.id}`}>
                          {c.name}
                        </option>
                      ))}
                    <option value="extra">An extra (no character)</option>
                    <option value="keep">
                      Leave as it is{nameOf(g.characterId) ? ` (${nameOf(g.characterId)})` : ""}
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
            Write their names into the scripts: each cue becomes the name of the person it is in that episode
            (&quot;TEAMMATE&quot; becomes their name). Only the cues change; each episode&apos;s previous
            script stays in its history.
          </span>
        </label>
        <Button type="submit" variant="primary" disabled={applying} data-testid="supporting-cast-apply">
          {applying ? "Applying…" : "Apply this cast"}
        </Button>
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
