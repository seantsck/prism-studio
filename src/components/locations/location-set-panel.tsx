"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ActionForm } from "@/components/action-form";
import { MakingProgress } from "@/components/images/making-progress";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import { ZoomImage } from "@/components/zoom-image";
import type { LocationSetViewId } from "@/domain/location-set";
import { priceText } from "@/domain/pricing/user-price";
import {
  chooseLocationView,
  makeLocationSet,
  moveScenesToLocation,
  stopLocationSet,
} from "@/server/location-set-actions";

export interface SetView {
  id: LocationSetViewId;
  label: string;
  hint: string;
  /** the script needs it (ticked to start); otherwise optional */
  needed?: boolean;
  picture: { url: string | null; assetId: string } | null;
  making: {
    attemptId: string;
    status: string;
    startedAt: string | null;
    createdAt: string;
    engine: string;
    retrying: string | null;
  } | null;
  failed: string | null;
}

export interface SetEngine {
  value: string;
  label: string;
  paid: boolean;
  test: boolean;
}

/** Pictures confirmed that have not started yet (waiting for the main view, or a free slot). */
interface Waiting {
  batch: string;
  model: string;
  views: LocationSetViewId[];
  confirmedTotalUsd: string;
  afterMain?: string;
}
export const storeKey = (locationId: string) => `prism-location-set-waiting:${locationId}`;
/** Said (with the Location's id) when pictures of it were started elsewhere and some wait. */
export const LOCATION_SET_WAITING_EVENT = "prism-location-set-waiting";
/** How often a picture waiting for a free slot asks again when nothing at its own location changes. */
const SLOT_RETRY_MS = 6000;
export type { Waiting as LocationSetWaiting };

/**
 * A Location's pictures, made together: the four views a Location needs, each ticked to start (every one not made
 * yet), one engine, one total price and one confirmation. The main view goes first and the others are made from it;
 * each picture being made shows how far along it is, and each finished one goes into the Visual Bible by itself.
 */
export function LocationSetPanel({
  slug,
  locationId,
  name,
  views,
  engines,
  suggested,
  prices,
  problems,
  locked,
  made = [],
  misplaced = [],
}: {
  slug: string;
  locationId: string;
  name: string;
  views: SetView[];
  engines: SetEngine[];
  suggested: string;
  /** per engine, per view: dollars (null: cannot be priced) */
  prices: Record<string, Record<string, number | null>>;
  problems: Record<string, Record<string, string>>;
  locked: boolean;
  /** pictures of this place already made that no view holds: any can become an empty view */
  made?: Array<{ assetId: string; url: string | null; what: string }>;
  /** scenes here whose headings name another of the project's Locations: offered to move there */
  misplaced?: Array<{ toId: string; toName: string; area: string; sceneIds: string[]; refs: string[] }>;
}) {
  const [engine, setEngine] = useState(
    engines.find((e) => e.value === suggested)?.value ??
      engines.find((e) => !e.test)?.value ??
      engines[0]?.value ??
      "",
  );
  const chosen = engines.find((e) => e.value === engine);
  const noMain = !views.find((v) => v.id === "main")?.picture;
  const [ticked, setTicked] = useState<Set<LocationSetViewId>>(
    () =>
      new Set(
        views
          .filter(
            (v) => !v.picture && !v.making && v.needed !== false && !(v.id === "main" && made.length > 0),
          )
          .map((v) => v.id),
      ),
  );
  const [waiting, setWaitingState] = useState<Waiting | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [sending, setSending] = useState(false);
  // pictures just started: shown as starting at once, until the page's next read shows where each one is
  const [starting, setStarting] = useState<{ ids: string[]; at: string } | null>(null);
  const viewsSeen = useRef(views);
  useEffect(() => {
    if (viewsSeen.current === views) return;
    viewsSeen.current = views;

    setStarting(null);
  }, [views]);
  const setWaiting = useCallback(
    (w: Waiting | null) => {
      setWaitingState(w && w.views.length ? w : null);
      try {
        if (w && w.views.length) sessionStorage.setItem(storeKey(locationId), JSON.stringify(w));
        else sessionStorage.removeItem(storeKey(locationId));
      } catch {
        /* storage unavailable: the waiting pictures live only in this page */
      }
    },
    [locationId],
  );
  // what was waiting when the page was left (same tab), read after hydration
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(storeKey(locationId));
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (raw) setWaitingState(JSON.parse(raw) as Waiting);
    } catch {
      /* nothing kept */
    }
  }, [locationId]);

  // pictures started from the all-locations step: what waits here is written there, then picked up
  useEffect(() => {
    const pick = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== locationId) return;
      try {
        const raw = sessionStorage.getItem(storeKey(locationId));
        setWaitingState(raw ? (JSON.parse(raw) as Waiting) : null);
      } catch {
        /* nothing kept */
      }
    };
    window.addEventListener(LOCATION_SET_WAITING_EVENT, pick);
    return () => window.removeEventListener(LOCATION_SET_WAITING_EVENT, pick);
  }, [locationId]);

  const priceOf = (id: string) => prices[engine]?.[id] ?? null;
  const waitingIds = new Set(waiting?.views ?? []);
  const picked = views.filter((v) => ticked.has(v.id) && !v.making && !waitingIds.has(v.id));
  const total = picked.some((v) => priceOf(v.id) == null)
    ? null
    : picked.reduce((s, v) => s + priceOf(v.id)!, 0);
  const problem = picked.map((v) => problems[engine]?.[v.id]).find(Boolean);
  const making = views.filter((v) => v.making);

  const send = useCallback(
    async (w: Waiting, auto: boolean) => {
      setSending(true);
      const form = new FormData();
      form.set("projectSlug", slug);
      form.set("locationId", locationId);
      form.set("views", w.views.join(","));
      form.set("model", w.model);
      form.set("batchId", w.batch);
      form.set("confirmedTotalUsd", w.confirmedTotalUsd);
      if (w.afterMain) form.set("fromMain", w.afterMain);
      try {
        const res = await makeLocationSet(form);
        if (res.ok) {
          if (res.started.length) {
            viewsSeen.current = views;
            setStarting({ ids: res.started, at: new Date().toISOString() });
          }
          setWaiting(
            res.waiting.length ? { ...w, views: res.waiting, afterMain: res.afterMain ?? w.afterMain } : null,
          );
          if (!auto) setMessage({ ok: true, text: res.message });
        } else {
          setWaiting(null);
          setMessage({ ok: false, text: res.error });
        }
      } catch {
        // a network blip: what was waiting stays, and the next refresh tries again
      } finally {
        setSending(false);
      }
    },
    [slug, locationId, setWaiting, views],
  );

  // the pictures waiting their turn are sent again as the page refreshes: once the main view is done, or a slot frees
  const mainView = views.find((v) => v.id === "main");
  const lastTry = useRef("");
  const lastTryAt = useRef(0);
  useEffect(() => {
    if (!waiting || sending) return;
    const mainDone = !!mainView?.picture && !mainView.making;
    const mainGone = !!mainView?.failed && !mainView.making;
    if (waiting.afterMain && !mainDone && !mainGone) return;
    // one try per change of what is being made here, and otherwise every few seconds: the slot that frees may be
    // another location's, which this one never sees change (no retry storm while every slot is busy)
    const now = `${making.map((v) => v.id).join(",")}|${mainDone}|${mainGone}`;
    if (lastTry.current === now && Date.now() - lastTryAt.current < SLOT_RETRY_MS) return;
    lastTry.current = now;
    lastTryAt.current = Date.now();
    void send(waiting, true);
  }, [waiting, sending, mainView, making, send]);

  const active = making.length > 0 || !!waiting || !!starting;

  const go = () => {
    const ids = views.filter((v) => ticked.has(v.id) && !v.making && !waitingIds.has(v.id)).map((v) => v.id);
    if (!ids.length || !chosen) return;
    const again = views.filter((v) => ids.includes(v.id) && v.picture).map((v) => v.label);
    const totalText = total == null ? "an unknown price" : chosen.paid ? priceText(total) : "free";
    if (
      !window.confirm(
        `Make ${ids.length === 1 ? "this picture" : `these ${ids.length} pictures`} of ${name} with ${chosen.label} for ${totalText}?${ids.includes("main") && ids.length > 1 ? " The main view is made first; the others are made from it." : ""}${again.length ? ` The new ${again.join(", ").toLowerCase()} replace${again.length === 1 ? "s" : ""} the current one${again.length === 1 ? "" : "s"}, which stay${again.length === 1 ? "s" : ""} among the pictures you made.` : ""}`,
      )
    )
      return;
    setMessage(null);
    void send(
      {
        batch: crypto.randomUUID().slice(0, 12),
        model: engine,
        views: ids,
        confirmedTotalUsd: total == null ? "" : total.toFixed(4),
      },
      false,
    );
  };

  const toggle = (id: LocationSetViewId) =>
    setTicked((t) => {
      const n = new Set(t);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const makeable = views.filter((v) => !v.making && !waitingIds.has(v.id));

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="location-set">
      {/* the page re-reads itself while anything is being made or waits: finished pictures appear on their own */}
      <RefreshWhileActive active={active} intervalMs={1500} />
      <p className="text-[12px] text-muted">
        The pictures {name}&apos;s scenes need: its main view, each part of it the scene headings name, each
        light the scenes need, and a reverse angle where people talk to each other.
      </p>
      {misplaced.map((m) => (
        <div
          key={m.toId}
          className="flex flex-wrap items-center gap-2 rounded-[3px] border border-warn/40 bg-warn/5 px-3 py-2"
          data-testid="location-set-misplaced"
        >
          <span>
            {m.refs.length === 1 ? "Scene" : "Scenes"} {m.refs.join(", ")}{" "}
            {m.refs.length === 1 ? "is" : "are"} in the {m.area}: {m.toName}, not {name}.
          </span>
          <ActionForm action={moveScenesToLocation} quiet>
            <input type="hidden" name="projectSlug" value={slug} />
            <input type="hidden" name="locationId" value={locationId} />
            <input type="hidden" name="toLocationId" value={m.toId} />
            {m.sceneIds.map((id) => (
              <input key={id} type="hidden" name="sceneId" value={id} />
            ))}
            <Button type="submit" size="sm" data-testid="location-set-move">
              Move {m.refs.length === 1 ? "it" : `these ${m.refs.length}`} to {m.toName}
            </Button>
          </ActionForm>
        </div>
      ))}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {views.map((v) => {
          const isWaiting = waitingIds.has(v.id);
          const making =
            v.making ??
            (starting?.ids.includes(v.id)
              ? {
                  status: "queued",
                  startedAt: null,
                  createdAt: starting.at,
                  engine: chosen?.value ?? engine,
                  retrying: null,
                }
              : null);
          return (
            <div
              key={v.id}
              className="space-y-1.5"
              data-testid="location-set-view"
              data-asset={v.picture?.assetId ?? ""}
              data-needed={v.needed !== false}
              data-view={v.id}
              data-state={making ? "making" : isWaiting ? "waiting" : v.picture ? "done" : "missing"}
            >
              {making ? (
                <MakingProgress
                  status={making.status}
                  startedAt={making.startedAt}
                  createdAt={making.createdAt}
                  engine={making.engine}
                  ratio="16:9"
                  retrying={making.retrying}
                  noun="picture"
                  testId="location-set-making"
                  compact
                />
              ) : v.picture?.url ? (
                <ZoomImage
                  src={v.picture.url}
                  alt={`${name}: ${v.label}`}
                  wrapperClassName="block w-full"
                  className="aspect-video w-full rounded-[3px] border border-line object-cover hover:border-accent/60"
                  caption={`${name} · ${v.label}`}
                />
              ) : (
                <div className="flex aspect-video items-center justify-center rounded-[3px] border border-dashed border-line2 px-2 text-center text-[11.5px] text-muted">
                  {isWaiting
                    ? waiting?.afterMain && v.id !== "main"
                      ? "Waiting for the main view"
                      : "Waiting for a free slot"
                    : v.failed
                      ? v.failed
                      : "Not made yet"}
                </div>
              )}
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={ticked.has(v.id)}
                  disabled={!!v.making || isWaiting || locked}
                  onChange={() => toggle(v.id)}
                  data-testid="location-set-tick"
                />
                <span>
                  <span className="font-medium">{v.label}</span>
                  {v.needed === false ? <span className="text-faint"> (optional)</span> : null}
                  {v.picture && !v.making ? <span className="text-pass"> ✓</span> : null}
                  <span className="block text-[11px] text-muted">
                    {v.hint}
                    {priceOf(v.id) != null && chosen?.paid ? ` · ${priceText(priceOf(v.id)!)}` : ""}
                    {v.picture && ticked.has(v.id) && !v.making ? " · made again, it replaces this one" : ""}
                  </span>
                </span>
              </label>
            </div>
          );
        })}
      </div>

      {made.length && !locked && views.some((v) => !v.picture && !v.making) ? (
        <div className="space-y-2 rounded-[3px] border border-line p-2.5" data-testid="location-set-made">
          <p className="font-medium">
            Pictures of {name} you already made
            <span className="block text-[11.5px] font-normal text-muted">
              Use one as a view
              {noMain
                ? ", above all the main view: the others are then made from it, so they show the same place"
                : ""}
              .
            </span>
          </p>
          <ul className="flex flex-wrap gap-3">
            {made.map((m) => (
              <li key={m.assetId} className="w-44 space-y-1" data-testid="location-set-made-picture">
                {m.url ? (
                  <ZoomImage
                    src={m.url}
                    alt={`${name}: ${m.what}`}
                    wrapperClassName="block w-full"
                    className="aspect-video w-full rounded-[3px] border border-line object-cover hover:border-accent/60"
                    caption={`${name} · ${m.what}`}
                  />
                ) : null}
                <div className="text-[11px] text-muted">{m.what}</div>
                <div className="flex flex-wrap gap-1">
                  {views
                    .filter((v) => !v.picture && !v.making)
                    .map((v) => (
                      <ActionForm key={v.id} action={chooseLocationView} quiet>
                        <input type="hidden" name="projectSlug" value={slug} />
                        <input type="hidden" name="locationId" value={locationId} />
                        <input type="hidden" name="assetId" value={m.assetId} />
                        <input type="hidden" name="view" value={v.id} />
                        <Button
                          type="submit"
                          size="sm"
                          variant={v.id === "main" ? "primary" : undefined}
                          data-testid="location-set-use"
                          data-view={v.id}
                        >
                          {v.id === "main" ? "Use as main view" : v.label}
                        </Button>
                      </ActionForm>
                    ))}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {noMain && picked.length > 0 && !ticked.has("main") ? (
        <p className="text-warn" data-testid="location-set-no-main">
          With no main view, each picture is drawn from the words alone and may not look like the same place.
          {made.length ? " Use one of your pictures as the main view first." : " Tick the main view too."}
        </p>
      ) : null}

      {locked ? (
        <p className="text-warn">{name} is locked: unlock it to make its pictures.</p>
      ) : engines.length === 0 ? (
        <p className="text-warn">No image engine is switched on for this server.</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="text-accent hover:underline"
            onClick={() =>
              setTicked(new Set(makeable.filter((v) => !v.picture && v.needed !== false).map((v) => v.id)))
            }
            data-testid="location-set-needed"
          >
            Tick what the script needs
          </button>
          <span className="text-faint">·</span>
          <button
            type="button"
            className="text-accent hover:underline"
            onClick={() => setTicked(new Set(makeable.filter((v) => !v.picture).map((v) => v.id)))}
            data-testid="location-set-all"
          >
            Tick every one not made
          </button>
          <span className="text-faint">·</span>
          <select
            value={engine}
            onChange={(e) => setEngine(e.target.value)}
            aria-label="Engine"
            className="w-auto"
            data-testid="location-set-engine"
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
            onClick={go}
            disabled={sending || picked.length === 0 || !!problem}
            data-testid="location-set-make"
          >
            {picked.length === 0
              ? making.length || waiting
                ? "Making the pictures…"
                : "Tick the pictures to make"
              : `Make ${picked.length === views.length ? "all " : ""}${picked.length} picture${picked.length === 1 ? "" : "s"} · ${
                  total == null ? "price unknown" : chosen?.paid ? priceText(total) : "free"
                }`}
          </Button>
          {making.length ? (
            <ActionForm
              action={stopLocationSet}
              quiet
              confirmMessage="Stop making these pictures? One the engine already started may still be charged by it."
            >
              <input type="hidden" name="projectSlug" value={slug} />
              <input type="hidden" name="locationId" value={locationId} />
              <Button
                type="submit"
                size="sm"
                data-testid="location-set-stop"
                onClick={() => setWaiting(null)}
              >
                Stop
              </Button>
            </ActionForm>
          ) : null}
        </div>
      )}
      {problem ? <p className="text-warn">{problem}</p> : null}
      {message ? (
        <p
          className={message.ok ? "text-pass" : "text-fail"}
          role="status"
          data-testid="location-set-message"
        >
          {message.text}
        </p>
      ) : null}
      <p className="text-[11.5px] text-muted">
        Each picture is drawn from {name}&apos;s description in the story&apos;s visual style. The main view
        is made first and the others from it, so they show the same place; each finished picture goes into the
        Visual Bible below.
      </p>
    </div>
  );
}
