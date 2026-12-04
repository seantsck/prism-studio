"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import { MUSIC_DESCRIPTION_MAX } from "@/domain/music";
import { priceText, showsOwnerCost, userPrice } from "@/domain/pricing/user-price";
import { confirmNow } from "@/lib/confirm-now";
import {
  chooseMusic,
  closeMusicSuggestion,
  makeMusic,
  quoteMusic,
  setMusicStyle,
  suggestMusic,
} from "@/server/episode-music-actions";
import type { MusicScene, MusicSuggestion } from "@/server/episode-music";

const usd = (n: number) => `$${n.toFixed(2)}`;
const mins = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const span = (numbers: string[]) =>
  numbers.length > 1 ? `Scenes ${numbers[0]} to ${numbers[numbers.length - 1]}` : `Scene ${numbers[0]}`;
const list = (xs: string[]) =>
  xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/**
 * PRISM'S SUGGESTION (src/domain/music-plan.ts): one press asks Prism for the whole episode's score; the creator reads
 * it (and can change any piece's mood or the style), then one press composes every piece at one confirmed price, sets
 * the style, and leaves the scenes Prism kept quiet with no music.
 */
export function MusicSuggestionBox({
  slug,
  episodeId,
  suggestion,
  scenes,
  style,
  blocked,
  onStarted,
  onMessage,
}: {
  slug: string;
  episodeId: string;
  suggestion: MusicSuggestion;
  scenes: MusicScene[];
  style: string;
  /** music cannot be composed on this site right now (the reason is shown by the panel) */
  blocked: boolean;
  onStarted: (ids: string[]) => void;
  onMessage: (m: { ok: boolean; text: string }) => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [styleText, setStyleText] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ text: string; cost: number } | null>(null);
  const { quote, request } = suggestion;
  const working = !!request && (request.status === "queued" || request.status === "running");
  const plan = request?.status === "ready" ? request.plan : null;
  const usable = !!plan && plan.pieces.length > 0;
  const failed = !!request && (request.status === "failed" || (request.status === "ready" && !usable));

  const form = (extra: Record<string, string>) => {
    const f = new FormData();
    f.set("projectSlug", slug);
    f.set("episodeId", episodeId);
    for (const [k, v] of Object.entries(extra)) f.set(k, v);
    return f;
  };
  const say = (ok: boolean, text: string) => onMessage({ ok, text });

  const ask = async () => {
    if (!quote.ok) return;
    const price = quote.paid ? priceText(quote.usd) : "free";
    if (
      !window.confirm(
        `Have Prism suggest the music for all ${scenes.length} scenes with ${quote.label} for ${price}? Nothing is composed until you press Compose.`,
      )
    )
      return;
    setBusy("ask");
    try {
      const r = await suggestMusic(
        form({ model: quote.model, ...(quote.paid ? { confirmedTotalUsd: quote.usd.toFixed(4) } : {}) }),
      );
      if (!r.ok) say(false, r.error);
      router.refresh();
    } catch {
      say(false, "The request did not go through. Try again.");
    } finally {
      setBusy(null);
    }
  };

  const putAway = async () => {
    if (!request) return;
    setBusy("away");
    try {
      const r = await closeMusicSuggestion(form({ proposalId: request.id }));
      if (!r.ok) say(false, r.error);
      router.refresh();
    } finally {
      setBusy(null);
    }
  };

  const pieceForm = () => {
    if (!plan) return null;
    return {
      sceneIds: plan.pieces.map((p) => p.fromId).join(","),
      texts: JSON.stringify(
        Object.fromEntries(plan.pieces.map((p) => [p.fromId, texts[p.fromId] ?? p.text])),
      ),
      through: JSON.stringify(
        Object.fromEntries(plan.pieces.filter((p) => p.throughId).map((p) => [p.fromId, p.throughId!])),
      ),
    };
  };

  // price it first: nothing is changed or composed until the creator says yes
  const composeAll = async () => {
    const extra = pieceForm();
    if (!plan || !extra) return;
    setBusy("compose");
    try {
      const q = await quoteMusic(form(extra));
      if (!q.ok) return say(false, q.error);
      if (!("scenes" in q) || q.scenes.length === 0)
        return say(
          false,
          ("skipped" in q ? q.skipped.map((x) => x.why).join(" ") : "") || "Nothing to compose.",
        );
      const cost = q.scenes.reduce((t, x) => t + x.usd, 0);
      const price = q.scenes.reduce((t, x) => t + (userPrice(x.usd) ?? 0), 0);
      const ms = q.scenes.reduce((t, x) => t + x.ms, 0);
      const covered = q.scenes.reduce((t, x) => t + 1 + x.covers.length, 0);
      const quiet = plan.silent.map((s) => s.number);
      const text =
        `Compose ${q.scenes.length} piece${q.scenes.length === 1 ? "" : "s"} (${mins(ms)} of music) for ${covered} scene${covered === 1 ? "" : "s"} for ${usd(price)}?` +
        (showsOwnerCost() ? ` (Prism's cost about ${usd(cost)})` : "") +
        (quiet.length ? ` Scene${quiet.length === 1 ? "" : "s"} ${list(quiet)} will have no music.` : "") +
        (q.skipped.length ? ` Not composed: ${q.skipped.map((x) => x.why).join("; ")}.` : "");
      const yes = confirmNow(text);
      if (yes === null) setAsking({ text, cost });
      else if (yes) await start(cost);
    } catch {
      say(false, "The request did not go through. Try again.");
    } finally {
      setBusy(null);
    }
  };

  const start = async (cost: number) => {
    const extra = pieceForm();
    if (!plan || !request || !extra) return;
    setAsking(null);
    setBusy("compose");
    try {
      const wanted = (styleText ?? plan.style).trim();
      if (wanted && wanted !== style.trim()) {
        const r = await setMusicStyle(form({ style: wanted }));
        if (!r.ok) return say(false, r.error);
      }
      const r = await makeMusic(form({ ...extra, confirmedTotalUsd: cost.toFixed(4) }));
      if (!r.ok) return say(false, r.error);
      for (const s of plan.silent) {
        const now = scenes.find((x) => x.id === s.id);
        if (now && now.choice !== "silent") await chooseMusic(form({ sceneId: s.id, choice: "none" }));
      }
      if ("started" in r) onStarted([...r.started, ...r.waiting]);
      if ("message" in r && r.message) say(!("skipped" in r) || r.skipped.length === 0, r.message);
      await closeMusicSuggestion(form({ proposalId: request.id }));
      router.refresh();
    } catch {
      say(false, "The request did not go through. Try again.");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="max-w-[80ch] space-y-2 border border-line bg-panel2 p-2.5" data-testid="music-suggestion">
      <RefreshWhileActive active={working} intervalMs={2500} />
      {working ? (
        <p className="text-muted" data-testid="music-suggestion-working">
          Prism is reading the episode and working out its score…
        </p>
      ) : usable && plan ? (
        <>
          <p>
            Prism suggests {plan.pieces.length} piece{plan.pieces.length === 1 ? "" : "s"} of music for this
            episode. Change any mood or the style, then compose them all at once.
          </p>
          <div className="space-y-1">
            <label className="text-[11.5px] text-muted" htmlFor={`music-plan-style-${episodeId}`}>
              Style of the whole score
            </label>
            <input
              id={`music-plan-style-${episodeId}`}
              className="w-full text-[12px]"
              maxLength={300}
              value={styleText ?? plan.style}
              onChange={(e) => setStyleText(e.target.value)}
              data-testid="music-suggestion-style"
            />
          </div>
          <ol className="space-y-2" data-testid="music-suggestion-pieces">
            {plan.pieces.map((p) => (
              <li key={p.fromId} className="space-y-1" data-testid="music-suggestion-piece">
                <p className="text-[12px]">
                  <span className="font-medium">{span(p.numbers)}</span>
                  <span className="text-muted"> · {mins(p.ms)}</span>
                  {p.split ? (
                    <span className="text-muted">
                      {" "}
                      · the same mood again: one piece can&apos;t run longer
                    </span>
                  ) : null}
                </p>
                <textarea
                  className="w-full text-[12px]"
                  rows={2}
                  maxLength={MUSIC_DESCRIPTION_MAX}
                  value={texts[p.fromId] ?? p.text}
                  onChange={(e) => setTexts((t) => ({ ...t, [p.fromId]: e.target.value }))}
                  aria-label={`The music for ${span(p.numbers).toLowerCase()}`}
                />
              </li>
            ))}
          </ol>
          {plan.silent.length ? (
            <p className="text-muted" data-testid="music-suggestion-silent">
              No music in scene{plan.silent.length === 1 ? "" : "s"} {list(plan.silent.map((s) => s.number))}:
              just the background and the lines.
            </p>
          ) : null}
          {plan.unplanned.length ? (
            <p className="text-muted">
              Prism said nothing usable about scene{plan.unplanned.length === 1 ? "" : "s"}{" "}
              {list(plan.unplanned)}: they stay as they are.
            </p>
          ) : null}
          {asking ? (
            <div className="space-y-1.5 border border-line p-2" data-testid="music-suggestion-confirm">
              <p>{asking.text}</p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void start(asking.cost)}
                  data-testid="music-suggestion-yes"
                >
                  Yes, compose them
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(null)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="primary"
              onClick={() => void composeAll()}
              disabled={!!busy || blocked}
              data-testid="music-suggestion-compose"
            >
              {busy === "compose"
                ? "Working out the price…"
                : plan.pieces.length === 1
                  ? "Compose it"
                  : `Compose all ${plan.pieces.length} pieces`}
            </Button>
            <button
              type="button"
              className="text-[11.5px] text-muted hover:underline"
              onClick={() => void putAway()}
              disabled={!!busy}
              data-testid="music-suggestion-discard"
            >
              Discard this suggestion
            </button>
          </div>
        </>
      ) : (
        <>
          {failed ? (
            <p className="text-fail">Prism&apos;s last suggestion could not be used. Ask again.</p>
          ) : null}
          <p className="text-muted">
            Let Prism read the episode and suggest its whole score: one style, where each piece starts, which
            scenes it carries on through, and which scenes stay quiet. You can change it before anything is
            composed.
          </p>
          {quote.ok ? (
            <Button
              type="button"
              variant="primary"
              onClick={() => void ask()}
              disabled={!!busy}
              data-testid="music-suggestion-ask"
            >
              {busy === "ask"
                ? "Asking Prism…"
                : `Suggest music for this episode · ${quote.paid ? priceText(quote.usd) : "free"}`}
            </Button>
          ) : (
            <p className="text-muted">{quote.reason}</p>
          )}
        </>
      )}
    </div>
  );
}
