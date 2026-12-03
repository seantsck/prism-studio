"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import { MUSIC_DESCRIPTION_MAX } from "@/domain/music";
import { showsOwnerCost, userPrice } from "@/domain/pricing/user-price";
import { confirmNow } from "@/lib/confirm-now";
import { cn } from "@/lib/utils";
import { chooseMusic, makeMusic, quoteMusic } from "@/server/episode-music-actions";
import type { EpisodeMusicState, MusicScene } from "@/server/episode-music";

const usd = (n: number) => `$${n.toFixed(2)}`;
const mins = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * MUSIC FOR EACH SCENE (docs/music.md): every scene is silent until music is chosen for it. Compose a scene's own music
 * from a mood (one price, one confirmation), or give it another scene's music, or none. The edit lays it under the
 * scene, below the lines and the shots' sounds, fading out at the scene's end.
 */
export function MusicPanel({
  slug,
  episodeId,
  scenes,
  shareable,
  unavailable,
}: { slug: string; episodeId: string } & EpisodeMusicState) {
  const router = useRouter();
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  // asked on the page when the browser's own dialogs are switched off (never spent without a yes)
  const [asking, setAsking] = useState<{
    sceneId: string;
    number: string;
    price: number;
    cost: number;
    ms: number;
    extra: Record<string, string>;
  } | null>(null);
  const making = scenes.some((s) => s.making);
  const withMusic = scenes.filter((s) => s.current).length;

  const formOf = (extra: Record<string, string>) => {
    const form = new FormData();
    form.set("projectSlug", slug);
    form.set("episodeId", episodeId);
    for (const [k, v] of Object.entries(extra)) form.set(k, v);
    return form;
  };

  const compose = async (s: MusicScene) => {
    setBusy(s.id);
    setMessage(null);
    try {
      const words = texts[s.id] ?? s.description;
      const extra = { sceneIds: s.id, texts: JSON.stringify({ [s.id]: words }) };
      const q = await quoteMusic(formOf(extra));
      if (!q.ok) return setMessage({ ok: false, text: q.error });
      if (!("scenes" in q) || !q.scenes.length)
        return setMessage({
          ok: false,
          text: ("skipped" in q ? q.skipped.map((x) => x.why).join(" ") : "") || "Nothing to compose.",
        });
      const cost = q.scenes.reduce((t, x) => t + x.usd, 0);
      const price = q.scenes.reduce((t, x) => t + (userPrice(x.usd) ?? 0), 0);
      const ask = { sceneId: s.id, number: s.number, price, cost, ms: q.scenes[0]!.ms, extra };
      const yes = confirmNow(
        `Compose ${mins(ask.ms)} of music for scene ${s.number} for ${usd(price)}?` +
          (showsOwnerCost() ? ` (Prism's cost about ${usd(cost)})` : ""),
      );
      if (yes === null) setAsking(ask);
      else if (yes) await start(ask);
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(null);
    }
  };

  const start = async (a: NonNullable<typeof asking>) => {
    setAsking(null);
    setBusy(a.sceneId);
    try {
      const r = await makeMusic(formOf({ ...a.extra, confirmedTotalUsd: a.cost.toFixed(4) }));
      if (!r.ok) return setMessage({ ok: false, text: r.error });
      if ("message" in r && r.message)
        setMessage({ ok: !("skipped" in r) || r.skipped.length === 0, text: r.message });
      router.refresh();
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(null);
    }
  };

  const choose = async (s: MusicScene, choice: string) => {
    setBusy(s.id);
    setMessage(null);
    try {
      const r = await chooseMusic(formOf({ sceneId: s.id, choice }));
      setMessage(r.ok ? { ok: true, text: r.message ?? "Saved." } : { ok: false, text: r.error });
      if (r.ok) router.refresh();
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="music">
      <RefreshWhileActive active={making} intervalMs={4000} />
      <p className="max-w-[80ch] text-muted">
        Every scene is silent until you give it music. Compose a scene&apos;s own piece from its mood (always
        instrumental, as long as the scene), or let it share another scene&apos;s music. It plays under the
        lines and the shots&apos; sounds and fades out at the scene&apos;s end.
      </p>
      {unavailable ? (
        <p className="text-warn" data-testid="music-unavailable">
          {unavailable}
        </p>
      ) : null}
      <p className="text-muted" data-testid="music-summary">
        {withMusic} of {scenes.length} scene{scenes.length === 1 ? "" : "s"}{" "}
        {withMusic === 1 ? "has" : "have"} music
      </p>
      {asking ? (
        <div
          className="max-w-[80ch] space-y-1.5 border border-line bg-panel2 p-2"
          data-testid="music-confirm"
        >
          <p>
            Compose {mins(asking.ms)} of music for scene {asking.number} for{" "}
            <span className="font-medium">{usd(asking.price)}</span>?
          </p>
          <div className="flex gap-2">
            <Button type="button" size="sm" onClick={() => void start(asking)} data-testid="music-yes">
              Yes, compose it
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {message ? (
        <p
          className={message.ok ? "text-pass" : "text-fail"}
          role={message.ok ? "status" : "alert"}
          data-testid="music-message"
        >
          {message.text}
        </p>
      ) : null}
      <div className="divide-y divide-line border border-line">
        {scenes.map((s) => {
          const others = shareable.filter((x) => x.sceneId !== s.id);
          const value =
            s.choice === "silent" ? "none" : s.choice === "own" ? "own" : (s.current?.attemptId ?? "none");
          return (
            <div
              key={s.id}
              className="space-y-1 p-2"
              data-testid="music-scene"
              data-scene={s.number}
              data-choice={s.choice}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-muted">{s.number}</span>
                <span className="font-medium">{s.heading}</span>
                <span className="text-[11.5px] text-muted">
                  {mins(s.lengthMs)}
                  {s.filmed ? "" : " (not every shot is filmed yet: the length may change)"}
                  {s.cut ? " · longer than 5 minutes: the music ends early" : ""}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="text-[11.5px] text-muted" htmlFor={`music-choice-${s.id}`}>
                  Music
                </label>
                <select
                  id={`music-choice-${s.id}`}
                  className="!w-auto"
                  value={value}
                  disabled={busy === s.id}
                  onChange={(e) => void choose(s, e.target.value)}
                  data-testid="music-choice"
                >
                  <option value="none">None</option>
                  <option value="own" disabled={!s.own}>
                    {s.own ? "Its own" : "Its own (compose it first)"}
                  </option>
                  {others.map((o) => (
                    <option key={o.attemptId} value={o.attemptId}>
                      Same as scene {o.number}
                    </option>
                  ))}
                </select>
                {s.current ? (
                  <audio
                    src={s.current.url}
                    controls
                    preload="none"
                    className="h-7"
                    data-testid="music-audio"
                  />
                ) : null}
                <span
                  className={cn(
                    "text-[11.5px]",
                    s.failed ? "text-fail" : s.current ? "text-pass" : "text-muted",
                  )}
                  data-testid="music-status"
                >
                  {s.making
                    ? "composing…"
                    : s.failed
                      ? s.failed
                      : s.current
                        ? s.current.fromScene
                          ? `♪ scene ${s.current.fromScene}'s music`
                          : "♪ its own music"
                        : "silent"}
                </span>
              </div>
              <textarea
                className="w-full text-[12px]"
                rows={2}
                maxLength={MUSIC_DESCRIPTION_MAX}
                value={texts[s.id] ?? s.description}
                onChange={(e) => setTexts((t) => ({ ...t, [s.id]: e.target.value }))}
                aria-label={`The music for scene ${s.number}`}
                data-testid="music-text"
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void compose(s)}
                  disabled={!!busy || s.making || !!unavailable}
                  data-testid="music-compose"
                >
                  {busy === s.id ? "Working out the price…" : s.own ? "Compose again" : "Compose its music"}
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
          );
        })}
      </div>
    </div>
  );
}
