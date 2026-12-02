"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ActionForm } from "@/components/action-form";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import { ZoomImage } from "@/components/zoom-image";
import { priceText } from "@/domain/pricing/user-price";
import { fillLocations } from "@/server/location-ai-actions";
import { makeLocationSet } from "@/server/location-set-actions";
import {
  LOCATION_SET_WAITING_EVENT,
  storeKey,
  type LocationSetWaiting,
  type SetEngine,
  type SetView,
} from "./location-set-panel";
import { MakingProgress } from "@/components/images/making-progress";

export interface AllLocationsItem {
  id: string;
  name: string;
  locked: boolean;
  /** it has a written description (its pictures are drawn from it) */
  described: boolean;
  /** Prism is writing its description now */
  describing: boolean;
  /** the price of Prism filling it in (dollars), or null when it cannot be priced */
  fillUsd: number | null;
  /** the pictures its script needs that are not made or being made, with their price per engine */
  missing: Array<{ id: string; label: string }>;
  /** pictures of it being made now */
  making: number;
  /** each picture its script needs (and any optional one made or being made), as its own panel shows it */
  views: SetView[];
  prices: Record<string, Record<string, number | null>>;
}

/**
 * Every Location of the project at once: 1) Prism writes the description of each one that has none (its pictures are
 * drawn from it), 2) the pictures each one's script needs (not the optional ones) are made, all for one total price
 * and one confirmation. Each Location's own panel shows its pictures being made and picks up what waits.
 */
export function AllLocationsPanel({
  slug,
  items,
  engines,
  suggested,
  fill,
}: {
  slug: string;
  items: AllLocationsItem[];
  engines: SetEngine[];
  suggested: string;
  /** the writer Prism fills in with */
  fill: { model: string; label: string; paid: boolean } | null;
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
  // pictures just started: shown as starting at once, until the page's next read shows where each one is
  const [startedNow, setStartedNow] = useState<{ byLocation: Record<string, string[]>; at: string } | null>(
    null,
  );
  const itemsSeen = useRef(items);
  useEffect(() => {
    if (itemsSeen.current === items) return;
    itemsSeen.current = items;

    setStartedNow(null);
  }, [items]);

  // what waits its turn (for its main view, or a free slot): kept by each location's panel for this tab
  const [waiting, setWaiting] = useState<Record<string, string[]>>({});
  useEffect(() => {
    const read = () => {
      const out: Record<string, string[]> = {};
      for (const i of items)
        try {
          const raw = sessionStorage.getItem(storeKey(i.id));
          if (raw) out[i.id] = (JSON.parse(raw) as LocationSetWaiting).views;
        } catch {
          /* nothing kept */
        }
      setWaiting(out);
    };
    read();
    const t = setInterval(read, 1500);
    window.addEventListener(LOCATION_SET_WAITING_EVENT, read);
    return () => {
      clearInterval(t);
      window.removeEventListener(LOCATION_SET_WAITING_EVENT, read);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.map((i) => i.id).join(",")]);
  // what already waits its turn is not offered again
  const list = items.map((i) => ({
    ...i,
    missing: i.missing.filter((v) => !waiting[i.id]?.includes(v.id)),
    queued: waiting[i.id]?.length ?? 0,
    views: i.views.map((v) =>
      v.making || !startedNow?.byLocation[i.id]?.includes(v.id)
        ? v
        : {
            ...v,
            making: {
              attemptId: "",
              jobId: null,
              status: "queued",
              startedAt: null,
              createdAt: startedNow.at,
              engine,
              retrying: null,
            },
          },
    ),
  }));
  const allViews = list.flatMap((i) => i.views);
  const madeCount = allViews.filter((v) => v.picture && !v.making).length;
  const makingCount = allViews.filter((v) => v.making).length;
  const waitingCount = Object.values(waiting).reduce((s, w) => s + w.length, 0);
  const neededCount = list.reduce((s, i) => s + i.views.filter((v) => v.needed !== false).length, 0);

  const toDescribe = list.filter((i) => !i.described && !i.describing && !i.locked);
  const describing = list.filter((i) => i.describing);
  const fillTotal = toDescribe.some((i) => i.fillUsd == null)
    ? null
    : toDescribe.reduce((s, i) => s + i.fillUsd!, 0);
  const ready = list.filter((i) => i.described && !i.locked && i.missing.length > 0);
  const notYet = list.filter((i) => !i.described && i.missing.length > 0);
  const priceOf = (i: AllLocationsItem) =>
    i.missing.some((v) => i.prices[engine]?.[v.id] == null)
      ? null
      : i.missing.reduce((s, v) => s + i.prices[engine]![v.id]!, 0);
  const count = ready.reduce((s, i) => s + i.missing.length, 0);
  const total = ready.some((i) => priceOf(i) == null) ? null : ready.reduce((s, i) => s + priceOf(i)!, 0);
  const making = list.reduce((s, i) => s + i.making, 0);

  const makeAll = async () => {
    if (!chosen || count === 0) return;
    const price = total == null ? "an unknown price" : chosen.paid ? priceText(total) : "free";
    if (
      !window.confirm(
        `Make the ${count} picture${count === 1 ? "" : "s"} the script needs for ${ready.length} location${ready.length === 1 ? "" : "s"} with ${chosen.label} for ${price}? Each location's main view is made first; its other pictures are made from it.`,
      )
    )
      return;
    setSending(true);
    setMessage(null);
    const done: string[] = [];
    const started: Record<string, string[]> = {};
    const refused: string[] = [];
    for (const i of ready) {
      const batch = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
      const views = i.missing.map((v) => v.id);
      const confirmed = priceOf(i);
      const form = new FormData();
      form.set("projectSlug", slug);
      form.set("locationId", i.id);
      form.set("views", views.join(","));
      form.set("model", engine);
      form.set("batchId", batch);
      form.set("confirmedTotalUsd", confirmed == null ? "" : confirmed.toFixed(4));
      try {
        const res = await makeLocationSet(form);
        if (!res.ok) {
          refused.push(`${i.name}: ${res.error}`);
          continue;
        }
        done.push(i.name);
        if (res.started.length) started[i.id] = res.started;
        if (res.waiting.length) {
          const w: LocationSetWaiting = {
            batch,
            model: engine,
            views: res.waiting,
            confirmedTotalUsd: confirmed == null ? "" : confirmed.toFixed(4),
            ...(res.afterMain ? { afterMain: res.afterMain } : {}),
          };
          try {
            sessionStorage.setItem(storeKey(i.id), JSON.stringify(w));
          } catch {
            /* storage unavailable: that location's panel cannot pick up what waits */
          }
          window.dispatchEvent(new CustomEvent(LOCATION_SET_WAITING_EVENT, { detail: i.id }));
        }
      } catch {
        refused.push(`${i.name}: it could not be started right now`);
      }
    }
    setSending(false);
    if (Object.keys(started).length) {
      itemsSeen.current = items;
      setStartedNow({ byLocation: started, at: new Date().toISOString() });
    }
    setMessage({
      ok: refused.length === 0,
      text: `${done.length ? `Making the pictures of ${done.join(", ")}.` : "Nothing was started."}${refused.length ? ` Not started: ${refused.join("; ")}.` : ""}`,
    });
    router.refresh();
  };

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="all-locations">
      <RefreshWhileActive
        active={describing.length > 0 || makingCount > 0 || waitingCount > 0}
        intervalMs={2000}
      />
      {/* where everything stands, at a glance */}
      <div className="space-y-1" data-testid="all-locations-progress">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="text-[13px] font-medium">
            {madeCount} of {neededCount} pictures made
          </span>
          <span className="text-muted">
            {makingCount ? `${makingCount} being made` : ""}
            {makingCount && waitingCount ? " · " : ""}
            {waitingCount ? `${waitingCount} waiting their turn` : ""}
            {!makingCount && !waitingCount && madeCount < neededCount
              ? "nothing is being made right now"
              : ""}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-line">
          <div
            className="h-full bg-accent transition-all duration-500"
            style={{ width: `${neededCount ? Math.round((100 * madeCount) / neededCount) : 0}%` }}
          />
        </div>
        {waitingCount ? (
          <p className="text-[11.5px] text-warn" data-testid="all-locations-keep-open">
            Keep this page open: the pictures waiting their turn start here, each as soon as its main view is
            done (or a slot frees). If you leave, come back and press Make again; nothing already made is made
            twice.
          </p>
        ) : null}
      </div>
      <section className="space-y-1.5" data-testid="all-locations-describe">
        <h3 className="font-medium">1. Descriptions</h3>
        {describing.length ? (
          <p className="text-muted" data-testid="all-locations-describing">
            Prism is describing {describing.map((i) => i.name).join(", ")}…
          </p>
        ) : null}
        {toDescribe.length === 0 ? (
          describing.length ? null : (
            <p className="text-pass">✓ Every location has a description.</p>
          )
        ) : (
          <ActionForm action={fillLocations} quiet className="flex flex-wrap items-center gap-2">
            <input type="hidden" name="projectSlug" value={slug} />
            {fill ? <input type="hidden" name="model" value={fill.model} /> : null}
            {toDescribe.map((i) => (
              <input key={i.id} type="hidden" name="locationId" value={i.id} />
            ))}
            {fillTotal != null && fill?.paid ? (
              <input type="hidden" name="confirmedTotalUsd" value={fillTotal.toFixed(4)} />
            ) : null}
            <span>
              {toDescribe.map((i) => i.name).join(", ")} {toDescribe.length === 1 ? "has" : "have"} no
              description: their pictures would be drawn from the name alone.
            </span>
            <Button
              type="submit"
              size="sm"
              variant="primary"
              disabled={!fill || fillTotal == null}
              data-testid="all-locations-fill"
            >
              Fill in {toDescribe.length === 1 ? "it" : `all ${toDescribe.length}`} with Prism ·{" "}
              {fillTotal == null ? "price unknown" : fill?.paid ? priceText(fillTotal) : "free"}
            </Button>
          </ActionForm>
        )}
      </section>

      <section className="space-y-1.5" data-testid="all-locations-pictures">
        <h3 className="font-medium">2. The pictures each location&apos;s script needs</h3>
        <ul className="space-y-3">
          {list.map((i) => {
            const w = new Set(waiting[i.id] ?? []);
            return (
              <li key={i.id} data-testid="all-locations-row" data-location={i.id} className="space-y-1.5">
                <div className="flex flex-wrap items-baseline gap-2">
                  <a href={`#location-${i.id}`} className="font-medium hover:underline">
                    {i.name}
                  </a>
                  <span className="text-muted">
                    {!i.missing.length && !i.making && !i.queued
                      ? "✓ all made"
                      : [
                          i.making ? `${i.making} being made` : "",
                          i.queued ? `${i.queued} waiting their turn` : "",
                          i.missing.length
                            ? `${i.missing.length} to make (${i.missing.map((v) => v.label.toLowerCase()).join(", ")})${
                                !i.described ? " · describe it first" : i.locked ? " · locked" : ""
                              }`
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {i.views.map((v) => (
                    <figure
                      key={v.id}
                      className="w-28 space-y-0.5"
                      data-testid="all-locations-picture"
                      data-state={
                        v.making ? "making" : v.picture ? "done" : w.has(v.id) ? "waiting" : "missing"
                      }
                    >
                      {v.making ? (
                        <MakingProgress
                          status={v.making.status}
                          startedAt={v.making.startedAt}
                          createdAt={v.making.createdAt}
                          engine={v.making.engine}
                          ratio="16:9"
                          retrying={v.making.retrying}
                          noun="picture"
                          testId="all-locations-making"
                          compact
                          tiny
                        />
                      ) : v.picture?.url ? (
                        <ZoomImage
                          src={v.picture.url}
                          alt={`${i.name}: ${v.label}`}
                          loading="lazy"
                          wrapperClassName="block w-full"
                          className="aspect-video w-full rounded-[3px] border border-line object-cover hover:border-accent/60"
                          caption={`${i.name} · ${v.label}`}
                        />
                      ) : (
                        <div className="flex aspect-video items-center justify-center rounded-[3px] border border-dashed border-line2 px-1 text-center text-[10.5px] text-muted">
                          {w.has(v.id)
                            ? v.id === "main"
                              ? "waiting for a slot"
                              : "waiting for the main view"
                            : v.failed
                              ? "failed"
                              : "not made"}
                        </div>
                      )}
                      <figcaption className="truncate text-[11px]">
                        {v.label}
                        {v.needed === false ? <span className="text-faint"> (optional)</span> : null}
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
              data-testid="all-locations-engine"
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
              data-testid="all-locations-make"
            >
              Make {count} picture{count === 1 ? "" : "s"} for {ready.length} location
              {ready.length === 1 ? "" : "s"} ·{" "}
              {total == null ? "price unknown" : chosen?.paid ? priceText(total) : "free"}
            </Button>
          </div>
        ) : null}
        {notYet.length && count === 0 && !making ? (
          <p className="text-muted">Their pictures can be made once they are described.</p>
        ) : null}
        <p className="text-[11.5px] text-muted">
          Optional pictures (a light only one scene needs, a reverse angle for a short exchange) are not
          included; tick them on a location to make them too.
        </p>
      </section>
      {message ? (
        <p
          className={message.ok ? "text-pass" : "text-warn"}
          role="status"
          data-testid="all-locations-message"
        >
          {message.text}
        </p>
      ) : null}
    </div>
  );
}
