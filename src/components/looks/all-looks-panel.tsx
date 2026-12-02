"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionForm } from "@/components/action-form";
import { MakingProgress } from "@/components/images/making-progress";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import { ZoomImage } from "@/components/zoom-image";
import type { LooksPlan } from "@/domain/look-plan";
import { priceText } from "@/domain/pricing/user-price";
import { applyLooks, discardLooks, makeLookPictures, planLooks } from "@/server/look-actions";

export interface AllLooksPicture {
  id: string;
  name: string;
  locked: boolean;
  picture: { url: string | null; assetId: string } | null;
  making: {
    status: string;
    startedAt: string | null;
    createdAt: string;
    engine: string;
    retrying: string | null;
  } | null;
  failed: string | null;
}

export interface AllLooksCharacter {
  id: string;
  name: string;
  /** they have a reference picture of their own (a Look picture is drawn from it) */
  hasViews: boolean;
  looks: AllLooksPicture[];
}

type Quote =
  { ok: true; model: string; label: string; paid: boolean; usd: number } | { ok: false; reason: string };

/** Look pictures the creator confirmed that have not started yet: the project had no free slot for them. */
interface Waiting {
  batch: string;
  model: string;
  /** each waiting Look and the price it was confirmed at */
  items: Array<{ id: string; costUsd: number }>;
}
const storeKey = (slug: string) => `prism-look-pictures-waiting:${slug}`;

/**
 * Every Look of the project at once, like All locations and All characters: 1) Prism proposes the outfits each
 * character with no Look needs, from where the scripts put them; the creator edits, ticks and creates them. 2) One
 * full-body picture of each Look that has none is made, all for one total price and one confirmation, each shown with
 * its progress. Pictures that do not fit in the project's free slots wait here and start on their own while the page is
 * open.
 */
export function AllLooksPanel({
  slug,
  toPlan,
  more,
  quote,
  request,
  characters,
  engines,
  suggested,
  prices,
  atOnce,
  activeInProject,
}: {
  slug: string;
  /** the characters with no Look yet that the next plan covers, with where the scripts put them */
  toPlan: Array<{ id: string; name: string; where: string }>;
  /** characters with no Look beyond those (planned by asking again) */
  more: number;
  quote: Quote;
  /** the newest plan request, while it is not applied or discarded */
  request: { id: string; status: string; plan: LooksPlan | null } | null;
  /** every character with at least one Look */
  characters: AllLooksCharacter[];
  engines: Array<{ value: string; label: string; paid: boolean; test: boolean }>;
  suggested: string;
  /** each Look's price with each engine (dollars; null: it cannot be made with it) */
  prices: Record<string, Record<string, number | null>>;
  atOnce: number;
  activeInProject: number;
}) {
  const router = useRouter();
  const [engine, setEngine] = useState(
    engines.find((e) => e.value === suggested)?.value ??
      engines.find((e) => !e.test)?.value ??
      engines[0]?.value ??
      "",
  );
  const chosen = engines.find((e) => e.value === engine);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [applied, setApplied] = useState<string | null>(null);

  // what waits for a free slot: kept for this tab, so a reload goes on with it
  const [waiting, setWaitingState] = useState<Waiting | null>(null);
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(storeKey(slug));
      const w = raw ? (JSON.parse(raw) as Waiting) : null;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (w && Array.isArray(w.items) && w.items.length) setWaitingState(w);
    } catch {
      /* nothing kept */
    }
  }, [slug]);
  const setWaiting = useCallback(
    (w: Waiting | null) => {
      const next = w && w.items.length ? w : null;
      setWaitingState(next);
      try {
        if (next) sessionStorage.setItem(storeKey(slug), JSON.stringify(next));
        else sessionStorage.removeItem(storeKey(slug));
      } catch {
        /* storage unavailable: what waits lives only in this page */
      }
    },
    [slug],
  );

  // pictures just started: shown as starting at once, until the page's next read shows where each one is
  const [startedNow, setStartedNow] = useState<{ ids: string[]; at: string } | null>(null);
  const seen = useRef(characters);
  useEffect(() => {
    if (seen.current === characters) return;
    seen.current = characters;
    setStartedNow(null);
  }, [characters]);

  const send = useCallback(
    async (w: Waiting) => {
      const form = new FormData();
      form.set("projectSlug", slug);
      form.set("lookIds", w.items.map((i) => i.id).join(","));
      form.set("model", w.model);
      form.set("batchId", w.batch);
      form.set("confirmedTotalUsd", w.items.reduce((s, i) => s + i.costUsd, 0).toFixed(4));
      const res = await makeLookPictures(form);
      if (!res.ok) {
        setWaiting(null);
        return res;
      }
      setWaiting({ ...w, items: w.items.filter((i) => res.waiting.includes(i.id)) });
      if (res.started.length) {
        seen.current = characters;
        setStartedNow((s) => ({
          ids: [...(s?.ids ?? []), ...res.started],
          at: s?.at ?? new Date().toISOString(),
        }));
      }
      return res;
    },
    [slug, setWaiting, characters],
  );

  // what waits is sent again every few seconds while the page is open and the project has a free slot
  const lastTry = useRef(0);
  const inFlight = useRef(false);
  useEffect(() => {
    if (!waiting || inFlight.current || sending || activeInProject >= atOnce) return;
    if (Date.now() - lastTry.current < 4000) return;
    lastTry.current = Date.now();
    inFlight.current = true;
    void send(waiting)
      .then((r) => {
        if (!r.ok) setMessage({ ok: false, text: `Not started: ${r.error}` });
      })
      .catch(() => {
        /* a network blip: what waits stays, and the next refresh tries again */
      })
      .finally(() => {
        inFlight.current = false;
      });
  });

  const waitingIds = new Set(waiting?.items.map((i) => i.id) ?? []);
  const startedIds = new Set(startedNow?.ids ?? []);
  const rows = characters.map((c) => ({
    ...c,
    looks: c.looks.map((l) =>
      l.making || !startedIds.has(l.id)
        ? l
        : {
            ...l,
            making: {
              status: "queued",
              startedAt: null,
              createdAt: startedNow!.at,
              engine,
              retrying: null,
            },
          },
    ),
  }));
  const all = rows.flatMap((c) => c.looks);
  const madeCount = all.filter((l) => l.picture && !l.making).length;
  const makingCount = all.filter((l) => l.making).length;
  const waitingCount = all.filter((l) => waitingIds.has(l.id) && !l.making && !l.picture).length;

  const costOf = (id: string) => prices[engine]?.[id] ?? null;
  // a Look with no picture, not being made or waiting, of a character with pictures of their own
  const missingOf = (c: (typeof rows)[number]) =>
    c.looks.filter((l) => !l.picture && !l.making && !l.locked && !waitingIds.has(l.id));
  const ready = rows
    .filter((c) => c.hasViews)
    .map((c) => ({ ...c, missing: missingOf(c).filter((l) => costOf(l.id) != null) }))
    .filter((c) => c.missing.length > 0);
  const needViews = rows.filter((c) => !c.hasViews && missingOf(c).length > 0);
  const count = ready.reduce((s, c) => s + c.missing.length, 0);
  const total = ready.reduce((s, c) => s + c.missing.reduce((x, l) => x + (costOf(l.id) ?? 0), 0), 0);

  const makeAll = async () => {
    if (!chosen || count === 0) return;
    const price = chosen.paid ? priceText(total) : "free";
    if (
      !window.confirm(
        `Make a picture of ${count} look${count === 1 ? "" : "s"} for ${ready.length} character${ready.length === 1 ? "" : "s"} with ${chosen.label} for ${price}? Each one is the character wearing the outfit, full body, drawn from their own reference pictures.`,
      )
    )
      return;
    setSending(true);
    setMessage(null);
    try {
      const res = await send({
        batch: crypto.randomUUID().replace(/-/g, "").slice(0, 12),
        model: engine,
        items: ready.flatMap((c) => c.missing.map((l) => ({ id: l.id, costUsd: costOf(l.id) ?? 0 }))),
      });
      setMessage(res.ok ? { ok: true, text: res.message } : { ok: false, text: res.error });
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setSending(false);
    }
    router.refresh();
  };

  const working = !!request && (request.status === "queued" || request.status === "running");
  const plan = request && request.status === "ready" ? request.plan : null;
  const unreadable = !!request && request.status === "ready" && !plan?.characters.length;
  const failed = !!request && request.status === "failed";

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="all-looks">
      <RefreshWhileActive
        active={working || makingCount > 0 || waitingCount > 0 || !!startedNow}
        intervalMs={2000}
      />
      <section className="space-y-1.5" data-testid="all-looks-plan">
        <h3 className="font-medium">1. The looks the scripts need</h3>
        {applied ? (
          <p className="text-pass" data-testid="all-looks-applied">
            {applied}
          </p>
        ) : null}
        {working ? (
          <p className="text-muted" data-testid="all-looks-working">
            Prism is working out what everyone wears, from where the scripts put them…
          </p>
        ) : plan?.characters.length ? (
          <LooksReview slug={slug} plan={plan} proposalId={request!.id} onApplied={setApplied} />
        ) : toPlan.length ? (
          <>
            {failed || unreadable ? (
              <p className="text-fail">Prism&apos;s last plan could not be used. Ask again.</p>
            ) : null}
            <p className="text-muted">
              No looks yet: {toPlan.map((c) => `${c.name}${c.where ? ` (${c.where})` : ""}`).join("; ")}
              {more ? `; and ${more} more, planned by asking again` : ""}. Prism proposes the fewest outfits
              that cover where the scripts put each one, with the same uniform for everyone who wears it. You
              edit and choose before anything is created.
            </p>
            {quote.ok ? (
              <ActionForm
                action={planLooks}
                quiet
                className="flex flex-wrap items-center gap-2"
                confirmMessage={`Have Prism plan the looks of ${toPlan.length} character${toPlan.length === 1 ? "" : "s"} with ${quote.label} for ${quote.paid ? priceText(quote.usd) : "free"}? Nothing is created until you review it.`}
              >
                <input type="hidden" name="projectSlug" value={slug} />
                <input type="hidden" name="model" value={quote.model} />
                <input type="hidden" name="confirmedTotalUsd" value={quote.usd.toFixed(4)} />
                <Button type="submit" variant="primary" data-testid="all-looks-plan-go">
                  Plan looks for {toPlan.length} character{toPlan.length === 1 ? "" : "s"} with Prism ·{" "}
                  {quote.paid ? priceText(quote.usd) : "free"}
                </Button>
              </ActionForm>
            ) : (
              <p className="text-muted">{quote.reason}</p>
            )}
          </>
        ) : (
          <p className={characters.length ? "text-pass" : "text-muted"}>
            {characters.length
              ? "✓ Every character in the scripts has a look."
              : "No character is in a scene yet: looks are planned from the scripts."}
          </p>
        )}
      </section>

      <section className="space-y-2" data-testid="all-looks-pictures">
        <h3 className="font-medium">2. A picture of each look</h3>
        {all.length ? (
          <div className="space-y-1" data-testid="all-looks-progress">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-[13px] font-medium">
                {madeCount} of {all.length} looks have a picture
              </span>
              <span className="text-muted">
                {[
                  makingCount ? `${makingCount} being made` : "",
                  waitingCount ? `${waitingCount} waiting their turn` : "",
                ]
                  .filter(Boolean)
                  .join(" · ") ||
                  (madeCount < all.length ? "nothing is being made right now" : "every look has its picture")}
              </span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-line">
              <div
                className="h-full bg-accent transition-all duration-500"
                style={{ width: `${Math.round((100 * madeCount) / all.length)}%` }}
              />
            </div>
            {waitingCount ? (
              <p className="text-[11.5px] text-warn" data-testid="all-looks-keep-open">
                Keep this page open: the pictures waiting their turn start here as slots free up. If you
                leave, come back and press Make again; nothing already made is made twice.
              </p>
            ) : null}
          </div>
        ) : (
          <p className="text-muted">Pictures are made once there are looks.</p>
        )}
        <ul className="space-y-3">
          {rows.map((c) => {
            const making = c.looks.filter((l) => l.making).length;
            const queued = c.looks.filter((l) => waitingIds.has(l.id) && !l.making && !l.picture).length;
            const missing = missingOf(c).length;
            const lockedBare = c.looks.filter((l) => l.locked && !l.picture && !l.making).length;
            return (
              <li key={c.id} data-testid="all-looks-row" data-character={c.id} className="space-y-1.5">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="font-medium">{c.name}</span>
                  <span className="text-muted">
                    {!making && !queued && !missing && !lockedBare
                      ? "✓ all made"
                      : [
                          making ? `${making} being made` : "",
                          queued ? `${queued} waiting their turn` : "",
                          missing ? `${missing} to make` : "",
                          lockedBare ? `${lockedBare} locked with no picture (unlock it to make one)` : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                  </span>
                  <a href={`#looks-${c.id}`} className="text-[11.5px] text-muted hover:underline">
                    Edit
                  </a>
                </div>
                {!c.hasViews && missing ? (
                  <p className="text-[11.5px] text-warn" data-testid="all-looks-needs-views">
                    {c.name} has no reference pictures yet, so a picture of a look would not be of them.{" "}
                    <Link href={`/projects/${slug}/characters#all-characters`} className="underline">
                      Make their views first
                    </Link>
                    .
                  </p>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  {c.looks.map((l) => (
                    <figure
                      key={l.id}
                      className="w-24 space-y-0.5"
                      data-testid="all-looks-picture"
                      data-look={l.id}
                      data-state={
                        l.making
                          ? "making"
                          : l.picture
                            ? "done"
                            : waitingIds.has(l.id)
                              ? "waiting"
                              : "missing"
                      }
                    >
                      {l.making ? (
                        <MakingProgress
                          status={l.making.status}
                          startedAt={l.making.startedAt}
                          createdAt={l.making.createdAt}
                          engine={l.making.engine}
                          ratio="2:3"
                          retrying={l.making.retrying}
                          noun="picture"
                          testId="all-looks-making"
                          compact
                          tiny
                        />
                      ) : l.picture?.url ? (
                        <ZoomImage
                          src={l.picture.url}
                          alt={`${c.name}: ${l.name}`}
                          loading="lazy"
                          wrapperClassName="block w-full"
                          className="aspect-[2/3] w-full rounded-[3px] border border-line object-cover hover:border-accent/60"
                          caption={`${c.name} · ${l.name}`}
                        />
                      ) : (
                        <div className="flex aspect-[2/3] items-center justify-center rounded-[3px] border border-dashed border-line2 px-1 text-center text-[10.5px] text-muted">
                          {waitingIds.has(l.id)
                            ? "waiting for a slot"
                            : l.failed
                              ? "failed"
                              : l.locked
                                ? "locked, no picture"
                                : "no picture"}
                        </div>
                      )}
                      <figcaption className="truncate text-[11px]" title={l.name}>
                        {l.name}
                      </figcaption>
                    </figure>
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
        {count > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={engine}
              onChange={(e) => setEngine(e.target.value)}
              aria-label="Engine"
              className="w-auto"
              data-testid="all-looks-engine"
            >
              {engines.map((e) => (
                <option key={e.value} value={e.value}>
                  {e.label}
                  {e.value === suggested ? " (suggested)" : ""}
                  {e.test ? " (test pattern)" : ""}
                </option>
              ))}
            </select>
            <Button
              type="button"
              variant="primary"
              onClick={() => void makeAll()}
              disabled={sending}
              data-testid="all-looks-make"
            >
              Make {count} picture{count === 1 ? "" : "s"} for {ready.length} character
              {ready.length === 1 ? "" : "s"} · {chosen?.paid ? priceText(total) : "free"}
            </Button>
          </div>
        ) : needViews.length === 0 &&
          all.some((l) => !l.picture && !l.making && !l.locked) &&
          !waitingCount ? (
          <p className="text-muted">These pictures cannot be made with this engine right now.</p>
        ) : null}
        {message ? (
          <p className={message.ok ? "text-pass" : "text-fail"} data-testid="all-looks-message">
            {message.text}
          </p>
        ) : null}
        <p className="text-[11.5px] text-muted">
          A look&apos;s picture is the character wearing it, full body, drawn from their own reference
          pictures and the look&apos;s description. To change an outfit, edit the look below and make its
          picture again in the Reference Studio.
        </p>
      </section>
    </div>
  );
}

/** Prism's plan, to edit and choose from: each ticked Look is created as written here. */
function LooksReview({
  slug,
  plan,
  proposalId,
  onApplied,
}: {
  slug: string;
  plan: LooksPlan;
  proposalId: string;
  onApplied: (message: string) => void;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const keys = plan.characters.flatMap((c) => c.looks.map((_, i) => `${c.characterId}:${i}`));
  const [ticked, setTicked] = useState<Set<string>>(new Set(keys));
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // applied here rather than through a form result: the review is gone once the plan is applied
  const apply = async () => {
    if (!formRef.current || applying) return;
    setApplying(true);
    setError(null);
    try {
      const r = await applyLooks(new FormData(formRef.current));
      if (r.ok) {
        onApplied(r.message ?? "Created.");
        router.refresh();
      } else setError(r.error);
    } catch {
      setError("The looks could not be created right now. Try again.");
    } finally {
      setApplying(false);
    }
  };
  const field = "w-full";
  return (
    <div className="space-y-3" data-testid="all-looks-review">
      <p className="text-muted">
        Prism&apos;s plan. Change anything, untick what you don&apos;t want, then create them. Their pictures
        are made in step 2.
      </p>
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
        {plan.characters.map((c) => (
          <fieldset
            key={c.characterId}
            className="space-y-2 border border-line p-2"
            data-testid="all-looks-review-character"
            data-character={c.characterId}
          >
            <legend className="px-1 font-medium">{c.name}</legend>
            {c.looks.map((l, i) => {
              const key = `${c.characterId}:${i}`;
              const on = ticked.has(key);
              return (
                <div
                  key={key}
                  className="grid gap-1.5 border-t border-line pt-2 first:border-t-0 first:pt-0 sm:grid-cols-[auto_1fr]"
                  data-testid="all-looks-review-look"
                >
                  <input
                    type="checkbox"
                    name={`use_${key}`}
                    value="1"
                    checked={on}
                    onChange={() =>
                      setTicked((t) => {
                        const n = new Set(t);
                        if (n.has(key)) n.delete(key);
                        else n.add(key);
                        return n;
                      })
                    }
                    className="mt-2 self-start"
                    aria-label={`Create ${l.name} for ${c.name}`}
                    data-testid="all-looks-review-use"
                  />
                  <div className={on ? "space-y-1.5" : "space-y-1.5 opacity-50"}>
                    <input
                      name={`name_${key}`}
                      defaultValue={l.name}
                      aria-label="Look name"
                      className="w-64 font-medium"
                      data-testid="all-looks-review-name"
                    />
                    <textarea
                      name={`wardrobe_${key}`}
                      defaultValue={l.wardrobe}
                      rows={2}
                      aria-label="Wardrobe"
                      className={field}
                    />
                    <div className="grid gap-1.5 sm:grid-cols-3">
                      <label className="space-y-0.5">
                        <span className="text-[11px] text-muted">Shoes</span>
                        <input name={`shoes_${key}`} defaultValue={l.shoes} className={field} />
                      </label>
                      <label className="space-y-0.5">
                        <span className="text-[11px] text-muted">Hair</span>
                        <input name={`hair_${key}`} defaultValue={l.hair} className={field} />
                      </label>
                      <label className="space-y-0.5">
                        <span className="text-[11px] text-muted">Accessories</span>
                        <input name={`accessories_${key}`} defaultValue={l.accessories} className={field} />
                      </label>
                    </div>
                    <label className="block space-y-0.5">
                      <span className="text-[11px] text-muted">
                        Worn (goes into the Bible&apos;s continuity rules)
                      </span>
                      <input name={`when_${key}`} defaultValue={l.when} className={field} />
                    </label>
                  </div>
                </div>
              );
            })}
          </fieldset>
        ))}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            variant="primary"
            disabled={applying || ticked.size === 0}
            data-testid="all-looks-apply"
          >
            {applying ? "Creating…" : `Create ${ticked.size} look${ticked.size === 1 ? "" : "s"}`}
          </Button>
          {error ? <span className="text-fail">{error}</span> : null}
        </div>
      </form>
      <ActionForm action={discardLooks} quiet className="inline">
        <input type="hidden" name="projectSlug" value={slug} />
        <input type="hidden" name="proposalId" value={proposalId} />
        <Button type="submit" data-testid="all-looks-discard">
          Discard this plan
        </Button>
      </ActionForm>
    </div>
  );
}
