"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { RunProgress, useRun } from "@/components/images/run-progress";
import { NotifyControl } from "@/components/notify/notify-control";
import { Button } from "@/components/ui";
import { showsOwnerCost, userPrice } from "@/domain/pricing/user-price";
import { SOUND_DESCRIPTION_MAX } from "@/domain/sound";
import { confirmNow } from "@/lib/confirm-now";
import { cn } from "@/lib/utils";
import { makeBackgrounds, quoteBackgrounds } from "@/server/episode-background-actions";
import type { BackgroundScene, EpisodeBackgroundState } from "@/server/episode-background";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const usd = (n: number) => `$${n.toFixed(2)}`;
const len = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

interface Asking {
  ids: string[];
  price: number;
  cost: number;
  skipped: string[];
}

/**
 * A BACKGROUND FOR EACH SCENE (docs/sound.md): the room, crowd or weather of the scene, made once as a smoothly
 * looping piece (at most 30 s) and repeated under the whole scene in the edit, so the background does not jump at
 * every cut. One price, one confirmation; each can be played and made again.
 */
export function BackgroundsPanel({
  slug,
  episodeId,
  scenes,
  unavailable,
}: { slug: string; episodeId: string } & EpisodeBackgroundState) {
  const router = useRouter();
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const making = scenes.some((s) => s.making);
  // this run's backgrounds, in one bar (docs/run-progress.md)
  const bgRun = useRun(`prism-background-run:${episodeId}`);
  const bgRunCounts = bgRun.tally((id) => {
    const s = scenes.find((x) => x.id === id);
    return s ? { working: s.making && !s.waiting, waiting: s.waiting, failed: !!s.failed } : null;
  });
  const done = scenes.filter((s) => s.current).length;
  const toMake = scenes.filter((s) => s.filmed && !s.current && !s.making);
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

  const ask = async (ids: string[], key: string) => {
    setBusy(key);
    setMessage(null);
    try {
      const q = await quoteBackgrounds(formOf({ sceneIds: ids.join(","), texts: edited(ids) }));
      if (!q.ok) return setMessage({ ok: false, text: q.error });
      if (!("scenes" in q)) return;
      if (!q.scenes.length)
        return setMessage({
          ok: false,
          text: `Nothing to make. ${q.skipped.map((x) => x.why).join(" ")}`.trim(),
        });
      const a: Asking = {
        ids: q.scenes.map((x) => x.id),
        price: q.scenes.reduce((t, x) => t + (userPrice(x.usd) ?? 0), 0),
        cost: q.scenes.reduce((t, x) => t + x.usd, 0),
        skipped: q.skipped.map((x) => x.why),
      };
      const yes = confirmNow(
        `Make the background of ${plural(a.ids.length, "scene")} for ${usd(a.price)}? Charged by ElevenLabs per second of sound.` +
          (showsOwnerCost() ? ` (Prism's cost about ${usd(a.cost)})` : ""),
      );
      if (yes === null) setAsking(a);
      else if (yes) await start(a);
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(null);
    }
  };

  const start = async (a: Asking) => {
    setAsking(null);
    setBusy("start");
    try {
      const r = await makeBackgrounds(
        formOf({ sceneIds: a.ids.join(","), texts: edited(a.ids), confirmedTotalUsd: a.cost.toFixed(4) }),
      );
      if (!r.ok) return setMessage({ ok: false, text: r.error });
      if ("started" in r && r.started.length + r.waiting.length) bgRun.start([...r.started, ...r.waiting]);
      if ("started" in r) setMessage({ ok: r.skipped.length === 0, text: r.message });
      router.refresh();
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="backgrounds">
      <RefreshWhileActive active={making} intervalMs={3000} />
      <p className="max-w-[80ch] text-muted">
        Each scene gets one background (the room, the crowd, the weather) that runs under every shot of the
        scene without a break, so it doesn&apos;t change at each cut. It is made once, at most 30 seconds
        long, to loop smoothly, and repeats under a longer scene. No voices and no music in it.
      </p>
      {unavailable ? (
        <p className="text-warn" data-testid="backgrounds-unavailable">
          {unavailable}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          onClick={() =>
            void ask(
              toMake.map((s) => s.id),
              "all",
            )
          }
          disabled={!!busy || !!unavailable || toMake.length === 0}
          data-testid="backgrounds-make"
        >
          {busy === "all"
            ? "Working out the price…"
            : toMake.length
              ? `Make the background of ${plural(toMake.length, "filmed scene")}`
              : "Nothing to make right now"}
        </Button>
        <span className="text-muted" data-testid="backgrounds-summary">
          {done} of {plural(scenes.length, "scene")} {done === 1 ? "has" : "have"} a background
          {scenes.some((s) => !s.filmed) ? ` · ${scenes.filter((s) => !s.filmed).length} not filmed yet` : ""}
        </span>
      </div>
      {asking ? (
        <div
          className="max-w-[80ch] space-y-1.5 border border-line bg-panel2 p-2"
          data-testid="backgrounds-confirm"
        >
          <p>
            Make the background of {plural(asking.ids.length, "scene")} for{" "}
            <span className="font-medium">{usd(asking.price)}</span>? ElevenLabs charges per second of sound.
          </p>
          {asking.skipped.length ? (
            <p className="text-muted">Not made: {asking.skipped.slice(0, 3).join(" ")}</p>
          ) : null}
          <div className="flex gap-2">
            <Button type="button" size="sm" onClick={() => void start(asking)} data-testid="backgrounds-yes">
              Yes, make it
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {bgRunCounts ? (
        <RunProgress
          counts={bgRunCounts}
          doing="Making"
          noun="background"
          onClear={bgRun.clear}
          serverHeld
          testId="bgRun-progress"
        />
      ) : null}
      {making ? <NotifyControl /> : null}
      {message ? (
        <p
          className={message.ok ? "text-pass" : "text-fail"}
          role={message.ok ? "status" : "alert"}
          data-testid="backgrounds-message"
        >
          {message.text}
        </p>
      ) : null}
      <div className="divide-y divide-line border border-line">
        {scenes.map((s: BackgroundScene) => (
          <div key={s.id} className="space-y-1 p-2" data-testid="background-scene" data-scene={s.number}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-muted">{s.number}</span>
              <span className="font-medium">{s.heading}</span>
              <span className="text-[11.5px] text-muted">
                scene {len(s.sceneMs)}
                {s.sceneMs > s.pieceMs ? ` · a ${len(s.pieceMs)} loop, repeated` : ""}
                {s.filmed ? "" : " (not every shot is filmed yet: the length may change)"}
              </span>
              {s.current ? (
                <audio
                  src={s.current.url}
                  controls
                  loop
                  preload="none"
                  className="h-7"
                  data-testid="background-audio"
                />
              ) : null}
              <span
                className={cn(
                  "text-[11.5px]",
                  s.failed ? "text-fail" : s.current ? "text-pass" : "text-muted",
                )}
                data-testid="background-status"
              >
                {s.waiting
                  ? "waiting its turn"
                  : s.making
                    ? "making…"
                    : s.failed
                      ? s.failed
                      : s.current
                        ? "has a background"
                        : "none yet"}
              </span>
            </div>
            <textarea
              className="w-full text-[12px]"
              rows={2}
              maxLength={SOUND_DESCRIPTION_MAX}
              value={texts[s.id] ?? s.description}
              onChange={(e) => setTexts((t) => ({ ...t, [s.id]: e.target.value }))}
              aria-label={`The background of scene ${s.number}`}
              data-testid="background-text"
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                onClick={() => void ask([s.id], s.id)}
                disabled={!!busy || s.making || !!unavailable}
                data-testid="background-make"
              >
                {busy === s.id ? "Working out the price…" : s.current ? "Make again" : "Make this one"}
              </Button>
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
        ))}
      </div>
    </div>
  );
}
