"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { RunProgress, useRun } from "@/components/images/run-progress";
import { Button } from "@/components/ui";
import { ZoomImage } from "@/components/zoom-image";
import { showsOwnerCost, userPrice } from "@/domain/pricing/user-price";
import { SOUND_DESCRIPTION_MAX } from "@/domain/sound";
import { confirmNow } from "@/lib/confirm-now";
import { cn } from "@/lib/utils";
import { makeSounds, quoteSounds } from "@/server/episode-sound-actions";
import type { EpisodeSoundsState, SoundShot } from "@/server/episode-sounds";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const usd = (n: number) => `$${n.toFixed(2)}`;
const secs = (ms: number) => `${(ms / 1000).toFixed(ms % 1000 ? 1 : 0)} s`;

interface Asking {
  total: number;
  cost: number;
  items: Array<{ id: string; usd: number }>;
  again: boolean;
  skipped: string[];
}

/**
 * SOUND FOR EVERY SHOT (docs/sound.md): each filmed shot's effects (its scene's background runs under it), from its notes (edit
 * them here), exactly as long as its clip. One price, one confirmation; each can be played and made again.
 */
export function SoundsPanel({
  slug,
  episodeId,
  episodeSlug,
  scenes,
  unavailable,
  atOnce,
  activeInProject,
}: { slug: string; episodeId: string; episodeSlug: string } & EpisodeSoundsState) {
  const router = useRouter();
  const [sceneId, setSceneId] = useState("");
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  // what was confirmed and waits for a free slot, at the price confirmed for each (never re-priced upward)
  const [waiting, setWaiting] = useState<{
    items: Array<{ id: string; usd: number }>;
    again: boolean;
  } | null>(null);

  const all = scenes.flatMap((s) => s.shots);
  const inScope = scenes.filter((s) => !sceneId || s.id === sceneId).flatMap((s) => s.shots);
  const filmed = all.filter((s) => s.lengthMs !== null);
  const withSound = filmed.filter((s) => s.sound?.fits).length;
  const making = all.filter((s) => s.making).length;
  const toMake = inScope.filter((s) => s.lengthMs !== null && !s.making && !s.sound?.fits);
  const active = making > 0 || !!waiting?.items.length;
  // this run's sounds, in one bar (docs/run-progress.md)
  const soundRun = useRun(`prism-sound-run:${episodeId}`);
  const soundRunCounts = soundRun.tally((id) => {
    const s = all.find((x) => x.id === id);
    return s
      ? { working: s.making, waiting: !!waiting?.items.some((x) => x.id === id), failed: !!s.failed }
      : null;
  });
  const textOf = (s: SoundShot) => texts[s.id] ?? s.description;
  const edited = (ids: string[]) =>
    JSON.stringify(
      Object.fromEntries(ids.filter((id) => texts[id] !== undefined).map((id) => [id, texts[id]])),
    );

  const formOf = (extra: Record<string, string>) => {
    const form = new FormData();
    form.set("projectSlug", slug);
    form.set("episodeId", episodeId);
    for (const [k, v] of Object.entries(extra)) form.set(k, v);
    return form;
  };

  // what waits is sent again every few seconds, one request at a time
  const inFlight = useRef(false);
  const lastTry = useRef(0);
  useEffect(() => {
    if (!waiting?.items.length || inFlight.current) return;
    if (Date.now() - lastTry.current < 3000) return;
    if (atOnce - activeInProject <= 0) return;
    lastTry.current = Date.now();
    inFlight.current = true;
    const ids = waiting.items.map((x) => x.id);
    const form = formOf({
      shotIds: ids.join(","),
      again: waiting.again ? "1" : "",
      texts: edited(ids),
      confirmedTotalUsd: waiting.items.reduce((t, x) => t + x.usd, 0).toFixed(4),
    });
    void (async () => {
      try {
        const r = await makeSounds(form);
        if (!r.ok) {
          setMessage({ ok: false, text: `Not started: ${r.error}` });
          setWaiting(null);
          return;
        }
        if (!("started" in r)) return;
        const done = new Set([...r.started, ...r.skipped.map((x) => x.id)]);
        setWaiting((w) => (w ? { ...w, items: w.items.filter((x) => !done.has(x.id)) } : w));
        if (r.skipped.length) setMessage({ ok: false, text: r.message });
        if (r.started.length) router.refresh();
      } catch {
        /* a network blip: what waits stays, and the next refresh tries again */
      } finally {
        inFlight.current = false;
      }
    })();
  });

  const ask = async (ids: string[] | null, again: boolean) => {
    setBusy(true);
    setMessage(null);
    try {
      const scope = ids ?? toMake.map((s) => s.id);
      const q = await quoteSounds(
        formOf({ shotIds: scope.join(","), again: again ? "1" : "", texts: edited(scope) }),
      );
      if (!q.ok) {
        setMessage({ ok: false, text: q.error });
        return;
      }
      if (!("shots" in q)) return;
      if (!q.shots.length) {
        setMessage({
          ok: false,
          text: `Nothing to make. ${q.skipped.map((x) => x.why).join(" ")}`.trim(),
        });
        return;
      }
      const a: Asking = {
        total: q.shots.reduce((s, x) => s + (userPrice(x.usd) ?? 0), 0),
        cost: q.shots.reduce((s, x) => s + x.usd, 0),
        items: q.shots.map((x) => ({ id: x.id, usd: x.usd })),
        again,
        skipped: q.skipped.map((x) => x.why),
      };
      const answer = confirmNow(
        `Make the sound of ${plural(a.items.length, "shot")} for ${usd(a.total)}? Charged by ElevenLabs per second of sound.`,
      );
      if (answer === null) setAsking(a);
      else if (answer) start(a);
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(false);
    }
  };

  const start = (a: Asking) => {
    setAsking(null);
    lastTry.current = 0;
    setWaiting({ items: a.items, again: a.again });
    soundRun.start(a.items.map((i) => i.id));
    setMessage({ ok: true, text: `Making the sound of ${plural(a.items.length, "shot")}…` });
  };

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="sounds">
      <RefreshWhileActive active={active} intervalMs={3000} />
      <p className="max-w-[80ch] text-muted">
        Each filmed shot gets its own sound effects (footsteps, the ball, a door), exactly as long as its
        clip, from what is written below (Prism starts from the shot&apos;s effects notes and its action;
        change the words to change the sound). No background and no voices: the scene&apos;s background runs
        under every shot, and your recorded lines are laid over both in the episode edit.
      </p>
      {unavailable ? (
        <p className="text-warn" data-testid="sounds-unavailable">
          {unavailable}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <select
          className="!w-auto"
          value={sceneId}
          onChange={(e) => setSceneId(e.target.value)}
          aria-label="Which scenes"
          data-testid="sounds-scene"
        >
          <option value="">Every scene</option>
          {scenes.map((s) => (
            <option key={s.id} value={s.id}>
              Scene {s.number}: {s.heading}
            </option>
          ))}
        </select>
        <Button
          type="button"
          onClick={() => void ask(null, false)}
          disabled={busy || !!unavailable || toMake.length === 0}
          data-testid="sounds-make"
        >
          {busy
            ? "Working out the price…"
            : toMake.length
              ? `Make the sound of ${plural(toMake.length, "shot")}`
              : "Nothing to make right now"}
        </Button>
        <span className="text-muted" data-testid="sounds-summary">
          {withSound} of {plural(filmed.length, "filmed shot")} {withSound === 1 ? "has" : "have"} a sound
          {making ? ` · ${making} being made` : ""}
          {waiting?.items.length ? ` · ${waiting.items.length} waiting for a free slot` : ""}
          {all.length > filmed.length ? ` · ${all.length - filmed.length} not filmed yet` : ""}
        </span>
      </div>
      {all.length > filmed.length && filmed.length === 0 ? (
        <p className="text-muted" data-testid="sounds-film-first">
          A shot&apos;s sound is made once it has its clip, at the clip&apos;s length:{" "}
          <Link className="text-accent hover:underline" href={`/projects/${slug}/film?ep=${episodeSlug}`}>
            film the shots first
          </Link>
          .
        </p>
      ) : null}

      {asking ? (
        <div
          className="max-w-[80ch] space-y-1.5 border border-line bg-panel2 p-2"
          data-testid="sounds-confirm"
        >
          <p>
            Make the sound of {plural(asking.items.length, "shot")} for{" "}
            <span className="font-medium">{usd(asking.total)}</span>? ElevenLabs charges per second of sound.
          </p>
          {asking.skipped.length ? (
            <p className="text-muted">Not made: {asking.skipped.slice(0, 3).join(" ")}</p>
          ) : null}
          <div className="flex gap-2">
            <Button type="button" size="sm" onClick={() => start(asking)} data-testid="sounds-yes">
              Yes, make it
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(null)}>
              Cancel
            </Button>
          </div>
          {showsOwnerCost() ? (
            <p className="text-[11px] text-faint">Owner view: Prism&apos;s cost about {usd(asking.cost)}.</p>
          ) : null}
        </div>
      ) : null}

      {soundRunCounts ? (
        <RunProgress
          counts={soundRunCounts}
          doing="Making"
          noun="sound"
          onClear={soundRun.clear}
          onStop={() => setWaiting(null)}
          testId="soundRun-progress"
        />
      ) : null}
      {message ? (
        <p
          className={message.ok ? "text-pass" : "text-fail"}
          role={message.ok ? "status" : "alert"}
          data-testid="sounds-message"
        >
          {message.text}
        </p>
      ) : null}

      <div className="space-y-3">
        {scenes
          .filter((s) => !sceneId || s.id === sceneId)
          .map((scene) => (
            <section key={scene.id}>
              <h4 className="mb-1 text-[11.5px] text-muted">
                <span className="mr-1.5 font-mono">{scene.number}</span>
                {scene.heading}
              </h4>
              <div className="divide-y divide-line border border-line">
                {scene.shots.map((s) => {
                  const waitingHere = !!waiting?.items.some((x) => x.id === s.id);
                  const state = s.making
                    ? "making"
                    : waitingHere
                      ? "waiting"
                      : s.lengthMs === null
                        ? "not-filmed"
                        : s.failed
                          ? "failed"
                          : s.sound?.fits
                            ? "sound"
                            : s.sound
                              ? "stale"
                              : "ready";
                  return (
                    <div
                      key={s.id}
                      className="flex flex-wrap items-start gap-2 p-1.5"
                      data-testid="sounds-shot"
                      data-shot={s.code}
                      data-state={state}
                    >
                      <div className="w-24 shrink-0">
                        {s.pictureUrl ? (
                          <ZoomImage
                            src={s.pictureUrl}
                            alt={`${s.code}: ${s.title}`}
                            className="aspect-video w-full object-cover"
                            loading="lazy"
                            caption={`${s.code} · ${s.title}`}
                          />
                        ) : (
                          <div className="aspect-video w-full bg-panel2" />
                        )}
                        <Link
                          href={s.href}
                          className="font-mono text-[11px] hover:underline"
                          aria-label={`Open shot ${s.code}`}
                        >
                          {s.code}
                        </Link>
                        <span className="ml-1 text-[11px] text-muted">
                          {s.lengthMs !== null ? secs(s.lengthMs) : ""}
                        </span>
                      </div>
                      <div className="min-w-[240px] flex-1 space-y-1">
                        <textarea
                          className="w-full text-[12px]"
                          rows={2}
                          maxLength={SOUND_DESCRIPTION_MAX}
                          value={textOf(s)}
                          onChange={(e) => setTexts((t) => ({ ...t, [s.id]: e.target.value }))}
                          aria-label={`What shot ${s.code} sounds like`}
                          data-testid="sounds-text"
                        />
                        <div className="flex flex-wrap items-center gap-2">
                          {s.sound ? (
                            <audio
                              src={s.sound.url}
                              controls
                              preload="none"
                              className="h-7"
                              data-testid="sounds-audio"
                            />
                          ) : null}
                          <span
                            className={cn(
                              "text-[11.5px]",
                              state === "failed"
                                ? "text-fail"
                                : state === "sound"
                                  ? "text-pass"
                                  : state === "stale"
                                    ? "text-warn"
                                    : "text-muted",
                            )}
                            data-testid="sounds-status"
                          >
                            {state === "making"
                              ? "making…"
                              : state === "waiting"
                                ? "waiting for a free slot"
                                : state === "not-filmed"
                                  ? "made once the shot is filmed"
                                  : state === "failed"
                                    ? s.failed
                                    : state === "sound"
                                      ? "✓ sound"
                                      : state === "stale"
                                        ? "made for a different length of clip: make it again"
                                        : "ready to make"}
                            {s.cut ? " · the clip is longer than 30 s: the sound ends early" : ""}
                          </span>
                          {s.lengthMs !== null && !s.making && !waitingHere ? (
                            <button
                              type="button"
                              className="text-[11.5px] text-accent hover:underline disabled:opacity-50"
                              disabled={busy || !!unavailable}
                              onClick={() => void ask([s.id], true)}
                              data-testid="sounds-redo"
                            >
                              {s.sound ? "Make again" : "Make this one"}
                            </button>
                          ) : null}
                          {texts[s.id] !== undefined && texts[s.id] !== s.defaultDescription ? (
                            <button
                              type="button"
                              className="text-[11.5px] text-muted hover:underline"
                              onClick={() => setTexts((t) => ({ ...t, [s.id]: s.defaultDescription }))}
                            >
                              Prism&apos;s words
                            </button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}
      </div>
    </div>
  );
}
