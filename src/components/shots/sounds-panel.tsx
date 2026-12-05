"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { RunProgress, useRun } from "@/components/images/run-progress";
import { NotifyControl } from "@/components/notify/notify-control";
import { stopWaiting } from "@/server/stop-waiting-actions";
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
  unavailable: wordsUnavailable,
  clipUnavailable = null,
}: { slug: string; episodeId: string; episodeSlug: string } & EpisodeSoundsState) {
  const router = useRouter();
  const [sceneId, setSceneId] = useState("");
  // how the sounds are made: from each clip (follows the action; docs/clip-sound.md) or from the words below
  const [engine, setEngine] = useState<"clip" | "words">(clipUnavailable ? "words" : "clip");
  const unavailable = engine === "clip" ? clipUnavailable : wordsUnavailable;
  const who = engine === "clip" ? "Runway" : "ElevenLabs";
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [sending, setSending] = useState(false);

  const all = scenes.flatMap((s) => s.shots);
  const inScope = scenes.filter((s) => !sceneId || s.id === sceneId).flatMap((s) => s.shots);
  const filmed = all.filter((s) => s.lengthMs !== null);
  // a sound that fits counts as made only when it was made the way chosen now
  const done = (s: SoundShot) => !!s.sound?.fits && s.sound.fromClip === (engine === "clip");
  const withSound = filmed.filter((s) => s.sound?.fits).length;
  // being made, and waiting their turn on the server (docs/film-waiting-list.md): the page only shows them
  const making = all.filter((s) => s.making && !s.waiting).length;
  const waitingCount = all.filter((s) => s.waiting).length;
  const toMake = inScope.filter((s) => s.lengthMs !== null && !s.making && !done(s));
  const active = making + waitingCount > 0 || sending;
  // this run's sounds, in one bar (docs/run-progress.md)
  const soundRun = useRun(`prism-sound-run:${episodeId}`);
  const soundRunCounts = soundRun.tally((id) => {
    const s = all.find((x) => x.id === id);
    return s ? { working: s.making && !s.waiting, waiting: s.waiting, failed: !!s.failed } : null;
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
    form.set("engine", engine);
    for (const [k, v] of Object.entries(extra)) form.set(k, v);
    return form;
  };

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
        `Make the sound of ${plural(a.items.length, "shot")} for ${usd(a.total)}? Charged by ${who} per second of sound.`,
      );
      if (answer === null) setAsking(a);
      else if (answer) start(a);
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(false);
    }
  };

  // one request at the confirmed price: the server starts what fits and keeps the rest on its waiting list
  const start = async (a: Asking) => {
    setAsking(null);
    soundRun.start(a.items.map((i) => i.id));
    setMessage(null);
    setSending(true);
    try {
      const ids = a.items.map((x) => x.id);
      const r = await makeSounds(
        formOf({
          shotIds: ids.join(","),
          again: a.again ? "1" : "",
          texts: edited(ids),
          confirmedTotalUsd: a.items.reduce((t, x) => t + x.usd, 0).toFixed(4),
        }),
      );
      if (!r.ok) setMessage({ ok: false, text: `Not started: ${r.error}` });
      else if ("started" in r) setMessage({ ok: !r.skipped.length, text: r.message });
    } catch {
      setMessage({
        ok: false,
        text: "The request did not finish. Some sounds may be on their way: the page shows what was sent.",
      });
    } finally {
      setSending(false);
      router.refresh();
    }
  };

  // STOP: what waits its turn on the server is taken off the list (never started, never charged)
  const stop = async () => {
    try {
      const r = await stopWaiting(
        formOf({
          kind: "sound",
          ids: all
            .filter((s) => s.waiting)
            .map((s) => s.id)
            .join(","),
        }),
      );
      setMessage(r.ok ? { ok: true, text: r.message ?? "Stopped." } : { ok: false, text: r.error });
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      router.refresh();
    }
  };

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="sounds">
      <RefreshWhileActive active={active} intervalMs={3000} />
      <p className="max-w-[80ch] text-muted">
        Each filmed shot gets its own sound effects (footsteps, the ball, a door), exactly as long as its
        clip: made from the clip itself, or from the words below (Prism starts from the shot&apos;s effects
        notes and its action). No background and no voices: the scene&apos;s background runs under every shot,
        and your recorded lines are laid over both in the episode edit.
      </p>
      <fieldset className="max-w-[80ch] space-y-1" data-testid="sounds-engine">
        <legend className="sr-only">How the sounds are made</legend>
        <label className="flex items-start gap-2">
          <input
            type="radio"
            name="sound-engine"
            className="mt-0.5"
            checked={engine === "clip"}
            onChange={() => setEngine("clip")}
            data-testid="sounds-engine-clip"
          />
          <span>
            From each clip{" "}
            <span className="text-muted">
              (best: an AI watches the finished clip and makes its sounds on the action, so a bounce sounds
              when the ball lands. About 10× the price of words. The words below only steer the kind of
              sound.)
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2">
          <input
            type="radio"
            name="sound-engine"
            className="mt-0.5"
            checked={engine === "words"}
            onChange={() => setEngine("words")}
            data-testid="sounds-engine-words"
          />
          <span>
            From the words below{" "}
            <span className="text-muted">(cheaper; the timing is the engine&apos;s guess)</span>
          </span>
        </label>
      </fieldset>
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
          disabled={busy || sending || !!unavailable || toMake.length === 0}
          data-testid="sounds-make"
        >
          {busy
            ? "Working out the price…"
            : sending
              ? "Sending…"
              : toMake.length
                ? `Make the sound of ${plural(toMake.length, "shot")}`
                : "Nothing to make right now"}
        </Button>
        <span className="text-muted" data-testid="sounds-summary">
          {withSound} of {plural(filmed.length, "filmed shot")} {withSound === 1 ? "has" : "have"} a sound
          {making ? ` · ${making} being made` : ""}
          {waitingCount ? ` · ${waitingCount} waiting for a free slot` : ""}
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
            <span className="font-medium">{usd(asking.total)}</span>? {who} charges per second of sound.
          </p>
          {asking.skipped.length ? (
            <p className="text-muted">Not made: {asking.skipped.slice(0, 3).join(" ")}</p>
          ) : null}
          <div className="flex gap-2">
            <Button type="button" size="sm" onClick={() => void start(asking)} data-testid="sounds-yes">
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
          onStop={() => void stop()}
          serverHeld
          testId="soundRun-progress"
        />
      ) : null}
      {making + waitingCount > 0 ? <NotifyControl /> : null}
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
                  const waitingHere = s.waiting;
                  const state = waitingHere
                    ? "waiting"
                    : s.making
                      ? "making"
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
