"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { ActionForm } from "@/components/action-form";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import { priceText } from "@/domain/pricing/user-price";
import { fillLocations } from "@/server/location-ai-actions";
import { makeLocationSet } from "@/server/location-set-actions";
import {
  LOCATION_SET_WAITING_EVENT,
  storeKey,
  type LocationSetWaiting,
  type SetEngine,
} from "./location-set-panel";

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

  const toDescribe = items.filter((i) => !i.described && !i.describing && !i.locked);
  const describing = items.filter((i) => i.describing);
  const fillTotal = toDescribe.some((i) => i.fillUsd == null)
    ? null
    : toDescribe.reduce((s, i) => s + i.fillUsd!, 0);
  const ready = items.filter((i) => i.described && !i.locked && i.missing.length > 0);
  const notYet = items.filter((i) => !i.described && i.missing.length > 0);
  const priceOf = (i: AllLocationsItem) =>
    i.missing.some((v) => i.prices[engine]?.[v.id] == null)
      ? null
      : i.missing.reduce((s, v) => s + i.prices[engine]![v.id]!, 0);
  const count = ready.reduce((s, i) => s + i.missing.length, 0);
  const total = ready.some((i) => priceOf(i) == null) ? null : ready.reduce((s, i) => s + priceOf(i)!, 0);
  const making = items.reduce((s, i) => s + i.making, 0);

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
    setMessage({
      ok: refused.length === 0,
      text: `${done.length ? `Making the pictures of ${done.join(", ")}.` : "Nothing was started."}${refused.length ? ` Not started: ${refused.join("; ")}.` : ""}`,
    });
    router.refresh();
  };

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="all-locations">
      <RefreshWhileActive active={describing.length > 0} intervalMs={3000} />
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
        <ul className="space-y-0.5">
          {items.map((i) => (
            <li key={i.id} data-testid="all-locations-row" data-location={i.id}>
              <span className="font-medium">{i.name}</span>{" "}
              <span className="text-muted">
                {i.missing.length === 0
                  ? i.making
                    ? `${i.making} being made`
                    : "✓ all made"
                  : `${i.missing.length} to make (${i.missing.map((v) => v.label.toLowerCase()).join(", ")})${
                      !i.described ? " · describe it first" : i.locked ? " · locked" : ""
                    }`}
              </span>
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
