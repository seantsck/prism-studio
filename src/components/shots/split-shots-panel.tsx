"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import { priceText } from "@/domain/pricing/user-price";
import { cn } from "@/lib/utils";
import { applySplits, closeSplits, suggestSplits } from "@/server/shot-split-actions";
import type { ShotSplitsState, SplitScene } from "@/server/shot-splits";

const secs = (ms: number) => `${Math.round(ms / 100) / 10} s`;

/**
 * SPLIT LONG SHOTS (docs/shot-splits.md): ask Prism's writer to split the long shots of a scene (or all of them) into
 * short ones, read each plan, tick the shots to split, apply. The original becomes part 1; nothing is deleted.
 */
export function SplitShotsPanel({
  slug,
  episodeId,
  look,
  overMs,
  engines,
  scenes,
  longCount,
}: { slug: string; episodeId: string } & ShotSplitsState) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const [engine, setEngine] = useState(engines[0]?.value ?? "");
  const chosen = engines.find((e) => e.value === engine) ?? engines[0];
  const working = scenes.some((s) => s.requests.some((r) => r.status === "queued" || r.status === "running"));
  // a scene can be asked when it has long shots and no plan on the way or waiting to be used
  const askable = scenes.filter(
    (s) => s.quote.ok && s.long.length > 0 && s.requests.length === 0 && s.ready.length === 0,
  );
  const total = askable.reduce((t, s) => t + (s.quote.ok ? s.quote.usd : 0), 0);
  const paid = askable.some((s) => s.quote.ok && s.quote.paid);

  const run = async (
    key: string,
    action: (f: FormData) => Promise<{ ok: boolean; message?: string; error?: string }>,
    fields: Array<[string, string]>,
  ) => {
    setBusy(key);
    setMessage(null);
    try {
      const f = new FormData();
      f.set("projectSlug", slug);
      f.set("episodeId", episodeId);
      for (const [k, v] of fields) f.append(k, v);
      const r = await action(f);
      setMessage(r.ok ? { ok: true, text: r.message ?? "Done." } : { ok: false, text: r.error ?? "Not done." });
      router.refresh();
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(null);
    }
  };

  const ask = (scene: SplitScene | null) => {
    const usd = scene ? (scene.quote.ok ? scene.quote.usd : 0) : total;
    const isPaid = scene ? scene.quote.ok && scene.quote.paid : paid;
    const what = scene ? `the ${scene.long.length} long shot${scene.long.length === 1 ? "" : "s"} of scene ${scene.number}` : `the ${longCount} long shots of ${askable.length} scenes`;
    if (
      !window.confirm(
        `Have Prism plan the cuts for ${what} for ${isPaid ? priceText(usd) : "free"}? No shot changes until you tick and split.`,
      )
    )
      return;
    void run(scene ? `ask-${scene.id}` : "ask-all", suggestSplits, [
      ...(chosen ? ([["engine", chosen.value]] as Array<[string, string]>) : []),
      ...(scene ? ([["sceneId", scene.id]] as Array<[string, string]>) : []),
      ...(isPaid ? ([["confirmedTotalUsd", (usd + 1e-6).toFixed(6)]] as Array<[string, string]>) : []),
    ]);
  };

  const toggle = (id: string) =>
    setUnticked((u) => {
      const n = new Set(u);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  if (scenes.length === 0)
    return (
      <p className="text-[12.5px] text-muted" data-testid="split-shots-none">
        No shot runs longer than {secs(overMs)}. Nothing to split.
      </p>
    );

  return (
    <div className="space-y-4 text-[12.5px]" data-testid="split-shots">
      <RefreshWhileActive active={working} intervalMs={3000} />
      <p className="max-w-[80ch] text-muted">
        A video engine makes everything after a clip&apos;s first picture up as it goes, so the longer a clip runs,
        the more faces, outfits and the room drift. {longCount} shot{longCount === 1 ? " runs" : "s run"} longer than{" "}
        {secs(overMs)}. Prism&apos;s writer can split each into 2 to 4 short shots that tell the same moment
        {look === "drawn" ? ", cut like anime" : ", cut like film coverage"}. Recorded lines are kept whole and move
        to the part where they&apos;re spoken. The original shot becomes part 1 and keeps its old picture and clip
        as history; each new part needs its own picture before filming.
      </p>
      {engines.length ? (
        <label className="flex flex-wrap items-center gap-2">
          <span className="text-muted">Plan the cuts for filming with</span>
          {engines.length > 1 ? (
            <select
              className="max-w-[18rem]"
              style={{ width: "auto" }}
              value={engine}
              onChange={(e) => setEngine(e.target.value)}
              data-testid="split-engine"
            >
              {engines.map((e) => (
                <option key={e.value} value={e.value}>
                  {e.label}
                </option>
              ))}
            </select>
          ) : (
            <span>{chosen?.label}</span>
          )}
          <span className="text-muted">
            (its shortest clip is {secs(chosen?.minMs ?? 2000)}, so no part is shorter)
          </span>
        </label>
      ) : null}
      {askable.length > 1 ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" onClick={() => ask(null)} disabled={!!busy} data-testid="split-ask-all">
            {busy === "ask-all" ? "Asking…" : `Plan the cuts for all ${askable.length} scenes`}
          </Button>
          <span className="text-muted">{paid ? priceText(total) : "Free"}</span>
        </div>
      ) : null}
      {message ? (
        <p className={cn(message.ok ? "text-pass" : "text-warn")} data-testid="split-message">
          {message.text}
        </p>
      ) : null}
      <div className="space-y-3">
        {scenes.map((scene) => {
          const busyHere = scene.requests.some((r) => r.status === "queued" || r.status === "running");
          const failed = scene.requests.filter((r) => r.status === "failed");
          const ticked = scene.ready.filter((s) => !unticked.has(s.shotId));
          return (
            <section
              key={scene.id}
              className="rounded-lg border border-line p-3"
              data-testid={`split-scene-${scene.number}`}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-[13px] font-medium">
                  Scene {scene.number}
                  <span className="ml-2 font-normal text-muted">{scene.heading}</span>
                </h3>
                {scene.long.length && !scene.ready.length && !scene.requests.length ? (
                  scene.quote.ok ? (
                    <Button
                      variant="secondary"
                      onClick={() => ask(scene)}
                      disabled={!!busy}
                      data-testid={`split-ask-${scene.number}`}
                    >
                      {busy === `ask-${scene.id}`
                        ? "Asking…"
                        : `Plan the cuts · ${scene.quote.paid ? priceText(scene.quote.usd) : "free"}`}
                    </Button>
                  ) : (
                    <span className="text-muted">{scene.quote.reason}</span>
                  )
                ) : null}
              </div>
              {scene.long.length ? (
                <p className="mt-1 text-muted">
                  Long:{" "}
                  {scene.long.map((s, i) => (
                    <span key={s.id}>
                      {i ? ", " : ""}
                      <span className="text-fg">{s.code}</span> {secs(s.ms)}
                    </span>
                  ))}
                </p>
              ) : null}
              {busyHere ? (
                <p className="mt-2 text-muted" data-testid="split-working">
                  Prism is planning the cuts…
                </p>
              ) : null}
              {failed.length ? (
                <p className="mt-2 text-warn">
                  Prism could not plan {failed.flatMap((r) => r.codes).join(", ")}: {failed[0]!.error ?? "the request failed"}.
                </p>
              ) : null}
              {scene.ready.length ? (
                <div className="mt-3 space-y-3">
                  {scene.ready.map((s) => (
                    <div key={s.shotId} className="space-y-1.5" data-testid={`split-plan-${s.code}`}>
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={!unticked.has(s.shotId)}
                          onChange={() => toggle(s.shotId)}
                          aria-label={`Split ${s.code}`}
                        />
                        <span className="font-medium">{s.code}</span>
                        <span className="text-muted">
                          {secs(s.ms)} into {s.parts.length} shots of{" "}
                          {s.parts.map((p) => secs(p.ms)).join(" + ")}
                        </span>
                      </label>
                      <ol className="ml-6 space-y-1">
                        {s.parts.map((p, i) => (
                          <li key={i} className="grid grid-cols-[3.5rem_1fr] gap-2">
                            <span className="text-muted">
                              {i === 0 ? s.code : `${s.code}-${i + 1}`}
                            </span>
                            <span>
                              <span className="text-muted">{p.shotSize} · </span>
                              {p.beat}
                              <span className="block text-muted">
                                {p.people.length ? p.people.join(", ") : "No one in frame"}
                                {p.lines.length ? ` · ${p.lines.join(" / ")}` : ""}
                              </span>
                            </span>
                          </li>
                        ))}
                      </ol>
                    </div>
                  ))}
                  <div className="flex flex-wrap items-center gap-3 pt-1">
                    <Button
                      variant="primary"
                      onClick={() =>
                        void run(
                          `apply-${scene.id}`,
                          applySplits,
                          ticked.map((s) => ["shotId", s.shotId]),
                        )
                      }
                      disabled={!!busy || ticked.length === 0}
                      data-testid={`split-apply-${scene.number}`}
                    >
                      {busy === `apply-${scene.id}`
                        ? "Splitting…"
                        : `Split ${ticked.length} shot${ticked.length === 1 ? "" : "s"}`}
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() =>
                        void run(
                          `away-${scene.id}`,
                          closeSplits,
                          scene.requests.map((r) => ["requestId", r.id]),
                        )
                      }
                      disabled={!!busy}
                    >
                      Put away
                    </Button>
                    <span className="text-muted">Free. Nothing is deleted.</span>
                  </div>
                </div>
              ) : null}
              {scene.kept.length ? (
                <p className="mt-2 text-muted">Prism would keep {scene.kept.join(", ")} whole.</p>
              ) : null}
              {scene.problems.length ? (
                <ul className="mt-2 space-y-0.5 text-warn">
                  {scene.problems.map((p) => (
                    <li key={p.code}>
                      {p.code} left as it is: {p.why}.
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          );
        })}
      </div>
    </div>
  );
}
