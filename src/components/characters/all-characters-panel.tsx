"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActionForm } from "@/components/action-form";
import { MakingProgress } from "@/components/images/making-progress";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import { ZoomImage } from "@/components/zoom-image";
import { PART_SIZE_LABEL } from "@/domain/character-ai";
import { priceText } from "@/domain/pricing/user-price";
import type { PartSize } from "@/domain/schemas";
import { fillCharacters } from "@/server/character-ai-actions";
import { makeReferenceViews } from "@/server/reference-view-actions";
import { readWaiting, writeWaiting, type Waiting } from "./view-checklist";

export interface AllCharactersView {
  id: string;
  label: string;
  needed: boolean;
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

export interface AllCharactersItem {
  id: string;
  name: string;
  size: PartSize;
  /** it has a written look or description (its pictures are drawn from it) */
  described: boolean;
  /** Prism is writing its sheet now */
  describing: boolean;
  /** the price of Prism filling it in (dollars), or null when it cannot be priced */
  fillUsd: number | null;
  fillWriter: { model: string; label: string; paid: boolean } | null;
  /** each view its part needs (and any other one made or being made) */
  views: AllCharactersView[];
  /** the views its part needs that are not made or being made */
  missing: Array<{ id: string; label: string }>;
  /** each missing view's price with each engine (dollars; null: it cannot be made with it) */
  prices: Record<string, Record<string, number | null>>;
}

/**
 * Every Character of the project at once, like All locations: 1) Prism writes the sheet of each one with none (its
 * pictures are drawn from it), 2) the reference views each one's part needs are made, all for one total price and one
 * confirmation, with each picture's progress shown as it is made. Views that do not fit in the project's free slots,
 * or that are made from a front view still being made, wait here and start on their own while the page is open (the
 * Character's own page picks them up too).
 */
export function AllCharactersPanel({
  slug,
  items,
  engines,
  suggested,
  atOnce,
  activeInProject,
}: {
  slug: string;
  items: AllCharactersItem[];
  engines: Array<{ value: string; label: string; paid: boolean; test: boolean }>;
  suggested: string;
  atOnce: number;
  activeInProject: number;
}) {
  const router = useRouter();
  const params = useParams<{ project: string }>();
  const [engine, setEngine] = useState(
    engines.find((e) => e.value === suggested)?.value ??
      engines.find((e) => !e.test)?.value ??
      engines[0]?.value ??
      "",
  );
  const chosen = engines.find((e) => e.value === engine);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  // what waits its turn (for its front view, its left profile, or a free slot): kept for this tab per Character
  const [waiting, setWaitingState] = useState<Record<string, Waiting>>({});
  const ids = items.map((i) => i.id).join(",");
  useEffect(() => {
    const out: Record<string, Waiting> = {};
    for (const id of ids.split(",").filter(Boolean)) {
      const w = readWaiting(id);
      if (w) out[id] = w;
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setWaitingState(out);
  }, [ids]);
  const setWaiting = useCallback((id: string, w: Waiting | null) => {
    writeWaiting(id, w);
    setWaitingState((all) => {
      const next = { ...all };
      if (w && w.items.length) next[id] = w;
      else delete next[id];
      return next;
    });
  }, []);

  // pictures just started: shown as starting at once, until the page's next read shows where each one is
  const [startedNow, setStartedNow] = useState<{ byCharacter: Record<string, string[]>; at: string } | null>(
    null,
  );
  const itemsSeen = useRef(items);
  useEffect(() => {
    if (itemsSeen.current === items) return;
    itemsSeen.current = items;
    setStartedNow(null);
  }, [items]);
  const markStarted = (id: string, viewIds: string[]) => {
    if (!viewIds.length) return;
    itemsSeen.current = items;
    setStartedNow((s) => ({
      byCharacter: { ...(s?.byCharacter ?? {}), [id]: [...(s?.byCharacter[id] ?? []), ...viewIds] },
      at: s?.at ?? new Date().toISOString(),
    }));
  };

  const send = useCallback(
    async (id: string, w: Waiting, auto: boolean) => {
      const form = new FormData();
      form.set("projectSlug", slug);
      form.set("characterId", id);
      form.set("views", w.items.map((i) => i.id).join(","));
      form.set("batchId", w.batch);
      form.set("model", w.model);
      if (w.afterFront) form.set("fromFront", w.afterFront);
      if (w.afterLeft) form.set("fromLeft", w.afterLeft);
      form.set("confirmedTotalUsd", w.items.reduce((s, i) => s + i.costUsd, 0).toFixed(4));
      const res = await makeReferenceViews(form);
      if (!res.ok) {
        setWaiting(id, null);
        return { ok: false as const, error: res.error };
      }
      const left = w.items.filter((i) => res.waiting.includes(i.id));
      setWaiting(
        id,
        left.length
          ? {
              ...w,
              items: left,
              afterFront: res.afterFront ?? w.afterFront,
              afterLeft: res.afterLeft ?? w.afterLeft,
            }
          : null,
      );
      if (auto && res.started.length) markStarted(id, res.started);
      return { ok: true as const, started: res.started };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [slug, setWaiting, items],
  );

  // what waits is sent again every few seconds while the page is open: it starts once its front view is done, or a
  // slot frees (the server says which; nothing is charged until a view starts)
  const lastTry = useRef<Record<string, number>>({});
  const inFlight = useRef<Set<string>>(new Set());
  useEffect(() => {
    // every character's front view goes first (each one's face is seen early, and its other views are made from it)
    const frontsWaiting = Object.values(waiting).some((w) => w.items.some((i) => i.id === "front"));
    for (const [id, w] of Object.entries(waiting)) {
      if (inFlight.current.has(id)) continue;
      if (frontsWaiting && !w.items.some((i) => i.id === "front")) continue;
      if (!w.afterFront && !w.afterLeft && activeInProject >= atOnce) continue;
      if (Date.now() - (lastTry.current[id] ?? 0) < 4000) continue;
      lastTry.current[id] = Date.now();
      inFlight.current.add(id);
      void send(id, w, true)
        .then((r) => {
          if (!r.ok) {
            const name = items.find((i) => i.id === id)?.name ?? "A character";
            setMessage({ ok: false, text: `${name}: not started. ${r.error}` });
          }
        })
        .catch(() => {
          /* a network blip: what waits stays, and the next refresh tries again */
        })
        .finally(() => inFlight.current.delete(id));
    }
  });

  // each Character as shown: what waits is not offered again, and what just started shows as starting
  const list = items.map((i) => {
    const w = new Set(waiting[i.id]?.items.map((x) => x.id) ?? []);
    const started = new Set(startedNow?.byCharacter[i.id] ?? []);
    return {
      ...i,
      waitingIds: w,
      afterFront: !!waiting[i.id]?.afterFront,
      missing: i.missing.filter((v) => !w.has(v.id) && !started.has(v.id)),
      views: i.views.map((v) =>
        v.making || !started.has(v.id)
          ? v
          : {
              ...v,
              making: {
                status: "queued",
                startedAt: null,
                createdAt: startedNow!.at,
                engine,
                retrying: null,
              },
            },
      ),
    };
  });
  const allViews = list.flatMap((i) => i.views.filter((v) => v.needed));
  const neededCount = allViews.length;
  const madeCount = allViews.filter((v) => v.picture && !v.making).length;
  const makingCount = list.flatMap((i) => i.views).filter((v) => v.making).length;
  const waitingCount = Object.values(waiting).reduce((s, w) => s + w.items.length, 0);

  const toDescribe = list.filter((i) => !i.described && !i.describing);
  const describing = list.filter((i) => i.describing);
  const writer = toDescribe.find((i) => i.fillWriter)?.fillWriter ?? null;
  const fillTotal = toDescribe.some((i) => i.fillUsd == null)
    ? null
    : toDescribe.reduce((s, i) => s + i.fillUsd!, 0);

  const ready = list.filter((i) => i.described && i.missing.length > 0);
  const notYet = list.filter((i) => !i.described && i.missing.length > 0);
  const costOf = (i: (typeof list)[number], id: string) => i.prices[engine]?.[id] ?? null;
  const priceOf = (i: (typeof list)[number]) =>
    i.missing.some((v) => costOf(i, v.id) == null)
      ? null
      : i.missing.reduce((s, v) => s + costOf(i, v.id)!, 0);
  const count = ready.reduce((s, i) => s + i.missing.length, 0);
  const total = ready.some((i) => priceOf(i) == null) ? null : ready.reduce((s, i) => s + priceOf(i)!, 0);

  const makeAll = async () => {
    if (!chosen || count === 0) return;
    const price = total == null ? "an unknown price" : chosen.paid ? priceText(total) : "free";
    if (
      !window.confirm(
        `Make the ${count} picture${count === 1 ? "" : "s"} the parts need for ${ready.length} character${ready.length === 1 ? "" : "s"} with ${chosen.label} for ${price}? Each one's front view is made first; its other views are made from it, so the face matches.`,
      )
    )
      return;
    setSending(true);
    setMessage(null);
    const done: string[] = [];
    const refused: string[] = [];
    for (const i of ready) {
      const w: Waiting = {
        batch: crypto.randomUUID().replace(/-/g, "").slice(0, 12),
        model: engine,
        items: i.missing.map((v) => ({ id: v.id, costUsd: costOf(i, v.id) ?? 0 })),
      };
      try {
        const r = await send(i.id, w, false);
        if (!r.ok) refused.push(`${i.name}: ${r.error}`);
        else {
          done.push(i.name);
          markStarted(i.id, r.started);
        }
      } catch {
        refused.push(`${i.name}: it could not be started right now`);
      }
    }
    setSending(false);
    setMessage({
      ok: refused.length === 0,
      text: `${done.length ? `Making the pictures of ${done.join(", ")}.` : "Nothing was started."}${refused.length ? ` Not started: ${refused.join("; ")}.` : ""}`,
    });
    router.refresh();
  };

  const href = (id: string) => `/projects/${params.project ?? slug}/characters/${id}`;

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="all-characters">
      <RefreshWhileActive
        active={describing.length > 0 || makingCount > 0 || waitingCount > 0 || !!startedNow}
        intervalMs={2000}
      />
      {/* where everything stands, at a glance */}
      <div className="space-y-1" data-testid="all-characters-progress">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-[13px] font-medium">
            {madeCount} of {neededCount} pictures made
          </span>
          <span className="text-muted">
            {[
              makingCount ? `${makingCount} being made` : "",
              waitingCount ? `${waitingCount} waiting their turn` : "",
              describing.length ? `${describing.length} being described` : "",
            ]
              .filter(Boolean)
              .join(" · ") ||
              (madeCount < neededCount ? "nothing is being made right now" : "every picture is made")}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-line">
          <div
            className="h-full bg-accent transition-all duration-500"
            style={{ width: `${neededCount ? Math.round((100 * madeCount) / neededCount) : 0}%` }}
          />
        </div>
        {waitingCount ? (
          <p className="text-[11.5px] text-warn" data-testid="all-characters-keep-open">
            Keep this page open: the pictures waiting their turn start here, each as soon as its front view is
            done (or a slot frees). If you leave, come back and press Make again; nothing already made is made
            twice.
          </p>
        ) : null}
      </div>

      <section className="space-y-1.5" data-testid="all-characters-describe">
        <h3 className="font-medium">1. Descriptions</h3>
        {describing.length ? (
          <p className="text-muted" data-testid="all-characters-describing">
            Prism is describing {describing.map((i) => i.name).join(", ")}… Each sheet fills in by itself when
            its answer arrives.
          </p>
        ) : null}
        {toDescribe.length ? (
          <>
            <p className="text-muted">
              Not described yet: {toDescribe.map((i) => i.name).join(", ")}. Their pictures are drawn from
              what Prism writes, from the script. To give one a real name first, rename it on its page.
            </p>
            {writer ? (
              <ActionForm
                action={fillCharacters}
                quiet
                className="flex flex-wrap items-center gap-2"
                confirmMessage={`Have Prism describe ${toDescribe.length} character${toDescribe.length === 1 ? "" : "s"} from the script with ${writer.label} for ${fillTotal == null ? "an unknown price" : writer.paid ? priceText(fillTotal) : "free"}?`}
              >
                <input type="hidden" name="projectSlug" value={slug} />
                <input type="hidden" name="model" value={writer.model} />
                {toDescribe.map((i) => (
                  <input key={i.id} type="hidden" name="characterId" value={i.id} />
                ))}
                <input type="hidden" name="confirmedTotalUsd" value={(fillTotal ?? 0).toFixed(4)} />
                <Button type="submit" variant="primary" data-testid="all-characters-fill">
                  Describe {toDescribe.length} with Prism ·{" "}
                  {fillTotal == null ? "price unknown" : writer.paid ? priceText(fillTotal) : "free"}
                </Button>
              </ActionForm>
            ) : (
              <p className="text-muted">Prism cannot write right now; describe them on their pages.</p>
            )}
          </>
        ) : !describing.length ? (
          <p className="text-pass">✓ Every character has a description.</p>
        ) : null}
      </section>

      <section className="space-y-2" data-testid="all-characters-pictures">
        <h3 className="font-medium">2. The pictures each part needs</h3>
        <ul className="space-y-3">
          {list.map((i) => (
            <li key={i.id} data-testid="all-characters-row" data-character={i.id} className="space-y-1.5">
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="font-medium">{i.name}</span>
                <span className="text-faint">{PART_SIZE_LABEL[i.size]}</span>
                <span className="text-muted">
                  {!i.missing.length && !i.views.some((v) => v.making) && !i.waitingIds.size
                    ? "✓ all made"
                    : [
                        i.views.filter((v) => v.making).length
                          ? `${i.views.filter((v) => v.making).length} being made`
                          : "",
                        i.waitingIds.size ? `${i.waitingIds.size} waiting their turn` : "",
                        i.missing.length
                          ? `${i.missing.length} to make${!i.described ? " · describe it first" : ""}`
                          : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                </span>
                <Link href={href(i.id)} className="text-[11.5px] text-muted hover:underline">
                  Open
                </Link>
              </div>
              <div className="flex flex-wrap gap-2">
                {i.views.map((v) => (
                  <figure
                    key={v.id}
                    className="w-20 space-y-0.5"
                    data-testid="all-characters-picture"
                    data-view={v.id}
                    data-state={
                      v.making
                        ? "making"
                        : v.picture
                          ? "done"
                          : i.waitingIds.has(v.id)
                            ? "waiting"
                            : "missing"
                    }
                  >
                    {v.making ? (
                      <MakingProgress
                        status={v.making.status}
                        startedAt={v.making.startedAt}
                        createdAt={v.making.createdAt}
                        engine={v.making.engine}
                        ratio="2:3"
                        retrying={v.making.retrying}
                        noun="picture"
                        testId="all-characters-making"
                        compact
                        tiny
                      />
                    ) : v.picture?.url ? (
                      <ZoomImage
                        src={v.picture.url}
                        alt={`${i.name}: ${v.label}`}
                        loading="lazy"
                        wrapperClassName="block w-full"
                        className="aspect-[2/3] w-full rounded-[3px] border border-line object-cover hover:border-accent/60"
                        caption={`${i.name} · ${v.label}`}
                      />
                    ) : (
                      <div className="flex aspect-[2/3] items-center justify-center rounded-[3px] border border-dashed border-line2 px-1 text-center text-[10.5px] text-muted">
                        {i.waitingIds.has(v.id)
                          ? i.afterFront &&
                            v.id !== "front" &&
                            !i.views.find((x) => x.id === "front")?.picture
                            ? "waiting for the front view"
                            : "waiting for a slot"
                          : v.failed
                            ? "failed"
                            : "not made"}
                      </div>
                    )}
                    <figcaption className="truncate text-[11px]">
                      {v.label}
                      {!v.needed ? <span className="text-faint"> (extra)</span> : null}
                    </figcaption>
                  </figure>
                ))}
              </div>
            </li>
          ))}
        </ul>
        {count > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={engine}
              onChange={(e) => setEngine(e.target.value)}
              aria-label="Engine"
              className="w-auto"
              data-testid="all-characters-engine"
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
              data-testid="all-characters-make"
            >
              Make {count} picture{count === 1 ? "" : "s"} for {ready.length} character
              {ready.length === 1 ? "" : "s"} ·{" "}
              {total == null ? "price unknown" : chosen?.paid ? priceText(total) : "free"}
            </Button>
          </div>
        ) : null}
        {notYet.length && count === 0 ? (
          <p className="text-muted">Their pictures can be made once they are described.</p>
        ) : null}
        {message ? (
          <p className={message.ok ? "text-pass" : "text-fail"} data-testid="all-characters-message">
            {message.text}
          </p>
        ) : null}
        <p className="text-[11.5px] text-muted">
          A lead gets all six views; a supporting part its front, 3/4, a profile and full body; a minor part
          its front and full body. Any other view can be made on the character&apos;s page.
        </p>
      </section>
    </div>
  );
}
