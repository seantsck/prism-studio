"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import { priceText, userPrice } from "@/domain/pricing/user-price";
import { cn } from "@/lib/utils";
import { lipSyncShots } from "@/server/lipsync-actions";
import type { LipSyncState } from "@/server/lipsync";

const secs = (ms: number) => `${Math.round(ms / 100) / 10} s`;

/**
 * LIP SYNC ON THE CLIP (docs/lip-sync-dub.md): tick filmed shots with lines, confirm one price, and Sync Labs redraws
 * each clip's mouths to its recorded lines. A finished one becomes the shot's clip; the old clip is kept.
 */
export function LipSyncPanel({ slug, episodeId, available, usdPerSecond, shots }: { slug: string; episodeId: string } & LipSyncState) {
  const router = useRouter();
  const open = shots.filter((s) => !s.done && !s.making);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const chosen = open.filter((s) => ticked.has(s.id));
  const total = chosen.reduce((t, s) => t + s.usd, 0);
  const working = shots.some((s) => s.making);

  const toggle = (id: string) =>
    setTicked((t) => {
      const n = new Set(t);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const go = async () => {
    if (!chosen.length) return;
    if (
      !window.confirm(
        `Fix the mouths on ${chosen.length} shot${chosen.length === 1 ? "" : "s"} with Sync Labs for ${priceText(total)}? Each becomes the shot's clip when it's done; the old clip is kept.`,
      )
    )
      return;
    setBusy(true);
    setMessage(null);
    try {
      const f = new FormData();
      f.set("projectSlug", slug);
      f.set("episodeId", episodeId);
      f.set("confirmedTotalUsd", (total + 1e-6).toFixed(6));
      for (const s of chosen) f.append("shotId", s.id);
      const r = await lipSyncShots(f);
      setMessage(r.ok ? { ok: true, text: r.message ?? "Started." } : { ok: false, text: r.error });
      if (r.ok) setTicked(new Set());
      router.refresh();
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="lipsync">
      <RefreshWhileActive active={working} intervalMs={4000} />
      <p className="max-w-[80ch] text-muted">
        Keeps a clip you like and fixes only the mouths: Sync Labs redraws them to the shot&apos;s recorded lines.
        About {priceText(usdPerSecond)} a second. It is made for human-like faces; drawn faces, several people
        talking in one frame, small faces and profiles may not come out well, so try one shot first.
      </p>
      {!available.ok ? (
        <p className="text-warn" data-testid="lipsync-unavailable">
          {available.reason}
        </p>
      ) : null}
      {shots.length === 0 ? (
        <p className="text-muted" data-testid="lipsync-none">
          No filmed shot with lines yet.
        </p>
      ) : (
        <ul className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
          {shots.map((s) => (
            <li key={s.id} className="flex items-center gap-2" data-testid="lipsync-shot">
              {s.done ? (
                <span className="text-pass">✓</span>
              ) : (
                <input
                  type="checkbox"
                  checked={ticked.has(s.id)}
                  onChange={() => toggle(s.id)}
                  disabled={!available.ok || s.making || busy}
                  aria-label={`Fix the mouths on ${s.code}`}
                  style={{ width: "auto" }}
                />
              )}
              <span className="font-medium">{s.code}</span>
              <span className="text-muted">
                {secs(s.clipMs)} · {s.lines} line{s.lines === 1 ? "" : "s"}
                {s.done
                  ? " · lip-synced"
                  : s.making
                    ? " · fixing…"
                    : ` · $${(userPrice(s.usd) ?? 0).toFixed(2)}`}
              </span>
              {s.failed && !s.making && !s.done ? <span className="text-warn">{s.failed}</span> : null}
            </li>
          ))}
        </ul>
      )}
      {available.ok && open.length ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" onClick={() => void go()} disabled={busy || chosen.length === 0} data-testid="lipsync-go">
            {busy
              ? "Starting…"
              : chosen.length
                ? `Fix the mouths on ${chosen.length} shot${chosen.length === 1 ? "" : "s"} · ${priceText(total)}`
                : "Tick the shots to fix"}
          </Button>
        </div>
      ) : null}
      {message ? (
        <p className={cn(message.ok ? "text-pass" : "text-warn")} data-testid="lipsync-message">
          {message.text}
        </p>
      ) : null}
    </div>
  );
}
