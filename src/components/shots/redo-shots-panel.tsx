"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { RunProgress, useRun } from "@/components/images/run-progress";
import { Button } from "@/components/ui";
import { ZoomImage } from "@/components/zoom-image";
import { MAX_REDO_NOTE, shotsByCode } from "@/domain/picture-redo";
import { showsOwnerCost, userPrice } from "@/domain/pricing/user-price";
import { confirmNow } from "@/lib/confirm-now";
import { cn } from "@/lib/utils";
import { quoteRedo, redoPictures } from "@/server/episode-redo-actions";
import type { EpisodeRedoState, RedoShot } from "@/server/episode-redo";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const usd = (n: number) => `$${n.toFixed(2)}`;

interface Choice {
  characterIds: string[];
  note: string;
}
interface Waiting {
  model: string;
  fresh: boolean;
  items: Array<{ shotId: string; usd: number } & Choice>;
}

/**
 * REDO PICTURES (docs/redo-pictures.md): the creator names the Shots whose picture is wrong (by tapping their pictures
 * or typing their codes), says who in each does not look like themselves and what else to change, and confirms one
 * price. Each is drawn again; the new picture replaces the old one, which stays on the Shot to choose back.
 */
export function RedoShotsPanel({
  slug,
  episodeId,
  scenes,
  engines,
  suggested,
  atOnce,
  activeInProject,
}: { slug: string; episodeId: string } & EpisodeRedoState) {
  const router = useRouter();
  const shots = scenes.flatMap((s) => s.shots);
  const byId = new Map(shots.map((s) => [s.id, s]));
  const [chosen, setChosen] = useState<Map<string, Choice>>(new Map());
  const [codes, setCodes] = useState("");
  const [fresh, setFresh] = useState(true);
  const [model, setModel] = useState(suggested);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [asking, setAsking] = useState<{ total: number; items: Waiting["items"]; skipped: string[] } | null>(
    null,
  );
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const redoing = shots.filter((s) => s.redoing || s.finishing).length;
  const active = redoing > 0 || !!waiting?.items.length;
  const redoRun = useRun(`prism-redo-run:${episodeId}`);
  const redoRunCounts = redoRun.tally((id) => {
    const s = byId.get(id);
    return s
      ? {
          working: s.redoing || s.finishing,
          waiting: !!waiting?.items.some((x) => x.shotId === id),
          failed: !!s.failed,
        }
      : null;
  });

  const toggle = (id: string) =>
    setChosen((m) => {
      const next = new Map(m);
      if (next.has(id)) next.delete(id);
      else next.set(id, { characterIds: [], note: "" });
      return next;
    });
  const update = (id: string, change: Partial<Choice>) => {
    setMessage(null);
    setChosen((m) => {
      const next = new Map(m);
      next.set(id, { ...(next.get(id) ?? { characterIds: [], note: "" }), ...change });
      return next;
    });
  };
  const addCodes = () => {
    const { found, unknown } = shotsByCode(
      shots.map((s) => ({ ...s, shotCode: s.code })),
      codes,
    );
    setChosen((m) => {
      const next = new Map(m);
      for (const s of found) if (!next.has(s.id)) next.set(s.id, { characterIds: [], note: "" });
      return next;
    });
    setCodes("");
    setMessage(
      unknown.length
        ? { ok: false, text: `No shot with a picture is called ${unknown.join(", ")} in this episode.` }
        : null,
    );
  };

  const formOf = (items: Array<{ shotId: string } & Choice>, extra: Record<string, string> = {}) => {
    const form = new FormData();
    form.set("projectSlug", slug);
    form.set("episodeId", episodeId);
    form.set("model", model);
    form.set("fresh", fresh ? "1" : "");
    form.set("items", JSON.stringify(items));
    for (const [k, v] of Object.entries(extra)) form.set(k, v);
    return form;
  };

  // what was confirmed and waits for a free slot is sent every few seconds, one request at a time
  const inFlight = useRef(false);
  const lastTry = useRef(0);
  useEffect(() => {
    if (!waiting?.items.length || inFlight.current) return;
    if (Date.now() - lastTry.current < 3000) return;
    const free = atOnce - activeInProject;
    if (free <= 0) return;
    const batch = waiting.items.slice(0, free);
    lastTry.current = Date.now();
    inFlight.current = true;
    const form = new FormData();
    form.set("projectSlug", slug);
    form.set("episodeId", episodeId);
    form.set("model", waiting.model);
    form.set("fresh", waiting.fresh ? "1" : "");
    form.set(
      "items",
      JSON.stringify(batch.map((i) => ({ shotId: i.shotId, characterIds: i.characterIds, note: i.note }))),
    );
    form.set("confirmedTotalUsd", batch.reduce((s, i) => s + i.usd, 0).toFixed(4));
    void redoPictures(form)
      .then((r) => {
        if (!r.ok) {
          setMessage({ ok: false, text: `Not started: ${r.error}` });
          setWaiting(null);
          return;
        }
        const done = new Set([...r.started, ...r.skipped.map((x) => x.id)]);
        setWaiting((w) => (w ? { ...w, items: w.items.filter((i) => !done.has(i.shotId)) } : w));
        if (r.skipped.length) setMessage({ ok: false, text: r.message });
        if (r.started.length) router.refresh();
      })
      .catch(() => {
        /* a network blip: what waits stays, and the next refresh tries again */
      })
      .finally(() => {
        inFlight.current = false;
      });
  });

  const start = (items: Waiting["items"]) => {
    setAsking(null);
    lastTry.current = 0;
    setWaiting({ model, fresh, items });
    redoRun.start(items.map((i) => i.shotId));
    setChosen(new Map());
    setMessage({
      ok: true,
      text: `Redoing ${plural(items.length, "picture")} as slots free up. Keep this page open.`,
    });
  };

  const ask = async () => {
    setMessage(null);
    const items = [...chosen.entries()].map(([shotId, c]) => ({ shotId, ...c }));
    const unsaid = items.filter((i) => i.characterIds.length === 0 && !i.note.trim());
    if (unsaid.length) {
      setMessage({
        ok: false,
        text: `Say who does not look like themselves, or what to change, for ${unsaid
          .map((i) => byId.get(i.shotId)?.code)
          .join(", ")}.`,
      });
      return;
    }
    setBusy(true);
    try {
      const q = await quoteRedo(formOf(items));
      if (!q.ok) {
        setMessage({ ok: false, text: q.error });
        return;
      }
      const priced = q.shots.map((s) => ({ ...items.find((i) => i.shotId === s.id)!, usd: s.usd }));
      const total = priced.reduce((s, i) => s + (userPrice(i.usd) ?? 0), 0);
      const skipped = q.skipped.map((x) => x.why);
      if (!priced.length) {
        setMessage({ ok: false, text: `Nothing to redo. ${skipped.join(" ")}` });
        return;
      }
      const answer = confirmNow(
        `Redo ${plural(priced.length, "picture")} for ${usd(total)}?${skipped.length ? `\n\nNot redone: ${skipped.join(" ")}` : ""}`,
      );
      if (answer === null) setAsking({ total, items: priced, skipped });
      else if (answer) start(priced);
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(false);
    }
  };

  const picked = [...chosen.keys()].map((id) => byId.get(id)).filter((s): s is RedoShot => !!s);
  const engineLabel = engines.find((e) => e.value === model)?.label ?? model;

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="redo-shots">
      <RefreshWhileActive active={active} intervalMs={3000} />
      <p className="max-w-[80ch] text-muted">
        Name the shots whose picture is wrong: pick them below or type their codes. For each, tick who does
        not look like themselves and say what else to change. Each is drawn again; the new picture replaces
        the old one, which stays on the shot&apos;s page if you want it back.
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <label className="text-muted" htmlFor="redo-codes">
          Shot codes
        </label>
        <input
          id="redo-codes"
          className="!w-56"
          placeholder="5B, 13A, 13C"
          value={codes}
          onChange={(e) => setCodes(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addCodes();
            }
          }}
          data-testid="redo-codes"
        />
        <Button type="button" size="sm" variant="ghost" onClick={addCodes} disabled={!codes.trim()}>
          Add
        </Button>
        {redoing ? (
          <span className="text-muted" data-testid="redo-progress">
            {plural(redoing, "picture")} being redone
            {waiting?.items.length ? ` · ${waiting.items.length} waiting their turn` : ""}
          </span>
        ) : null}
      </div>

      {picked.length ? (
        <ul className="divide-y divide-line border border-line" data-testid="redo-chosen">
          {picked.map((s) => {
            const c = chosen.get(s.id)!;
            return (
              <li
                key={s.id}
                className="flex flex-wrap items-start gap-3 p-2"
                data-testid="redo-row"
                data-shot={s.code}
              >
                {s.pictureUrl ? (
                  <ZoomImage
                    src={s.pictureUrl}
                    alt={`${s.code}: ${s.title}`}
                    className="aspect-video w-40 border border-line object-cover"
                    wrapperClassName="block shrink-0"
                    caption={`${s.code} · ${s.title}`}
                  />
                ) : null}
                <div className="min-w-64 flex-1 space-y-1.5">
                  <div className="flex items-center gap-2">
                    <Link href={s.href} className="font-mono font-semibold text-accent hover:underline">
                      {s.code}
                    </Link>
                    <span className="truncate text-muted">{s.title}</span>
                    <button
                      type="button"
                      className="ml-auto text-[11.5px] text-muted hover:text-fail"
                      onClick={() => toggle(s.id)}
                      aria-label={`Do not redo ${s.code}`}
                    >
                      Remove
                    </button>
                  </div>
                  {s.cast.length ? (
                    <fieldset className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <legend className="sr-only">Who does not look like themselves</legend>
                      <span className="text-[11.5px] text-muted">Doesn&apos;t look like themselves:</span>
                      {s.cast.map((p) => (
                        <label key={p.id} className="flex items-center gap-1">
                          <input
                            type="checkbox"
                            checked={c.characterIds.includes(p.id)}
                            onChange={(e) =>
                              update(s.id, {
                                characterIds: e.target.checked
                                  ? [...c.characterIds, p.id]
                                  : c.characterIds.filter((x) => x !== p.id),
                              })
                            }
                            data-testid="redo-person"
                          />
                          {p.name}
                        </label>
                      ))}
                    </fieldset>
                  ) : null}
                  <input
                    className="w-full max-w-xl"
                    maxLength={MAX_REDO_NOTE}
                    placeholder="What's wrong? e.g. Mitsuki looks too old; her hair should be shorter"
                    aria-label={`What to change in ${s.code}`}
                    value={c.note}
                    onChange={(e) => update(s.id, { note: e.target.value })}
                    data-testid="redo-note"
                  />
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}

      {picked.length ? (
        <div className="space-y-2">
          <label className="flex max-w-[80ch] items-start gap-2">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={fresh}
              onChange={(e) => setFresh(e.target.checked)}
              data-testid="redo-fresh"
            />
            <span>
              Draw the people fresh from their reference pictures{" "}
              <span className="text-muted">
                (best when someone doesn&apos;t look like themselves: a new picture is made from the
                people&apos;s and the place&apos;s reference pictures, and the current picture is not sent.
                Turn it off to change the current picture instead, e.g. for the light or the framing.)
              </span>
            </span>
          </label>
          <div className="flex flex-wrap items-center gap-2">
            {engines.length > 1 ? (
              <select
                className="!w-auto"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                aria-label="Engine"
                data-testid="redo-engine"
              >
                {engines.map((e) => (
                  <option key={e.value} value={e.value}>
                    {e.label}
                  </option>
                ))}
              </select>
            ) : null}
            <Button type="button" onClick={() => void ask()} disabled={busy || !model} data-testid="redo-go">
              {busy ? "Working out the price…" : `Redo ${plural(picked.length, "picture")}`}
            </Button>
            <Button type="button" variant="ghost" onClick={() => setChosen(new Map())}>
              Clear
            </Button>
          </div>
        </div>
      ) : null}

      {asking ? (
        <div className="space-y-1 border border-line bg-panel2 p-2" data-testid="redo-confirm">
          <div className="flex flex-wrap items-center gap-2">
            <span>
              Redo {plural(asking.items.length, "picture")} with {engineLabel} for {usd(asking.total)}?
            </span>
            <Button type="button" size="sm" onClick={() => start(asking.items)} data-testid="redo-yes">
              Yes, redo
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(null)}>
              Cancel
            </Button>
          </div>
          {asking.skipped.length ? <p className="text-warn">Not redone: {asking.skipped.join(" ")}</p> : null}
          {showsOwnerCost() ? (
            <p className="text-[11px] text-faint">
              Owner view: Prism&apos;s cost about {usd(asking.items.reduce((s, i) => s + i.usd, 0))}.
            </p>
          ) : null}
        </div>
      ) : null}

      {redoRunCounts ? (
        <RunProgress
          counts={redoRunCounts}
          doing="Redoing"
          noun="picture"
          onClear={redoRun.clear}
          onStop={() => setWaiting(null)}
          testId="redoRun-progress"
        />
      ) : null}
      {message ? (
        <p
          className={message.ok ? "text-pass" : "text-fail"}
          role={message.ok ? "status" : "alert"}
          data-testid="redo-message"
        >
          {message.text}
        </p>
      ) : null}

      <details open className="border border-line" data-testid="redo-pictures">
        <summary className="cursor-pointer px-2 py-1.5 text-muted">
          Pick the pictures to redo ({shots.length}): tap a code to pick it, a picture to see it large
        </summary>
        <div className="space-y-2 p-2">
          {scenes.map((scene) => (
            <section key={scene.id}>
              <h4 className="mb-1 text-[11.5px] text-muted">
                <span className="mr-1.5 font-mono">{scene.number}</span>
                {scene.heading}
              </h4>
              <div className="flex flex-wrap gap-1.5">
                {scene.shots.map((s) => {
                  const on = chosen.has(s.id);
                  const busy = s.redoing || s.finishing;
                  return (
                    <div
                      key={s.id}
                      className={cn(
                        "w-28 border",
                        on ? "border-accent ring-1 ring-accent" : "border-line",
                        busy && "opacity-60",
                      )}
                      data-testid="redo-tile"
                      data-shot={s.code}
                    >
                      {s.pictureUrl ? (
                        <ZoomImage
                          src={s.pictureUrl}
                          alt={`${s.code}: ${s.title}`}
                          className="aspect-video w-full object-cover"
                          loading="lazy"
                          caption={
                            <>
                              {s.code} · {s.title}
                              {s.lastNote ? (
                                <span className="block text-[11px] opacity-80">Last asked: {s.lastNote}</span>
                              ) : null}
                            </>
                          }
                        >
                          {!busy ? (
                            <Button
                              type="button"
                              size="sm"
                              onClick={() => toggle(s.id)}
                              data-testid="redo-zoom-toggle"
                            >
                              {on ? "Don't redo this one" : "Redo this one"}
                            </Button>
                          ) : null}
                        </ZoomImage>
                      ) : (
                        <div className="aspect-video w-full bg-panel2" />
                      )}
                      <button
                        type="button"
                        onClick={() => toggle(s.id)}
                        disabled={busy}
                        aria-pressed={on}
                        title={s.lastNote ? `Last asked: ${s.lastNote}` : `Redo ${s.code}`}
                        className="block w-full px-1 py-0.5 text-left font-mono text-[11px] hover:bg-panel2"
                        data-testid="redo-thumb"
                        data-shot={s.code}
                      >
                        {on ? "✓ " : ""}
                        {s.code}
                        {s.redoing ? <span className="ml-1 font-sans text-muted">redoing…</span> : null}
                        {!s.redoing && s.finishing ? (
                          <span className="ml-1 font-sans text-muted">finishing…</span>
                        ) : null}
                        {!busy && s.failed ? <span className="ml-1 font-sans text-fail">failed</span> : null}
                        {!busy && !s.failed && s.lastNote ? (
                          <span className="ml-1 font-sans text-muted" data-testid="redo-done">
                            redone
                          </span>
                        ) : null}
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      </details>
    </div>
  );
}
