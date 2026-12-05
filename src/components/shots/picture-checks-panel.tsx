"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import { confirmNow } from "@/lib/confirm-now";
import {
  checkPictures,
  quotePictureChecks,
  setPictureChecksAuto,
  stopPictureChecks,
} from "@/server/picture-check-actions";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const usd = (n: number) => `$${n.toFixed(2)}`;

export interface PictureChecksSummary {
  scenes: Array<{ id: string; number: string; heading: string; unchecked: number }>;
  lookedRight: number;
  needALook: number;
  unchecked: number;
  failed: number;
  queued: number;
  auto: boolean;
  unavailable: boolean;
  /** the most one picture's check can cost, as the creator pays it */
  perPictureUsd: number | null;
  /** why the last checks could not run (the newest one), if any did not */
  lastError: string | null;
}

/**
 * CHECK PICTURES BEFORE FILMING (docs/picture-checks.md): an AI looks at each Shot picture next to the main pictures of
 * its people and place and the series style, and flags what is off. It only advises: what to redo is the creator's
 * call, in Redo pictures (flagged pictures can be added there in one press).
 */
export function PictureChecksPanel({
  slug,
  episodeId,
  summary,
}: {
  slug: string;
  episodeId: string;
  summary: PictureChecksSummary;
}) {
  const router = useRouter();
  const [sceneId, setSceneId] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [asking, setAsking] = useState<{ count: number; priceUsd: number } | null>(null);
  const s = summary;

  const formOf = (extra: Record<string, string> = {}) => {
    const f = new FormData();
    f.set("projectSlug", slug);
    f.set("episodeId", episodeId);
    f.set("sceneId", sceneId);
    for (const [k, v] of Object.entries(extra)) f.set(k, v);
    return f;
  };
  const run = async (fn: () => Promise<{ ok: boolean; message?: string; error?: string }>) => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await fn();
      setMessage(
        r.ok ? { ok: true, text: r.message ?? "Done." } : { ok: false, text: r.error ?? "Not done." },
      );
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(false);
      router.refresh();
    }
  };
  const start = (priceUsd: number) => {
    setAsking(null);
    void run(() => checkPictures(formOf({ confirmedPriceUsd: priceUsd.toFixed(4) })));
  };
  const ask = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const q = await quotePictureChecks(formOf());
      if (!q.ok) return setMessage({ ok: false, text: q.error });
      if (!q.count) return setMessage({ ok: true, text: "Every picture here is checked already." });
      const answer = confirmNow(`Check ${plural(q.count, "picture")} for up to ${usd(q.priceUsd)}?`);
      if (answer === null) setAsking(q);
      else if (answer) start(q.priceUsd);
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(false);
    }
  };

  if (s.unavailable)
    return (
      <p className="text-[12.5px] text-warn" data-testid="checks-unavailable">
        Picture checks need a one-time database update (migration 0081) that has not been applied yet.
      </p>
    );

  const toCheck = sceneId ? (s.scenes.find((x) => x.id === sceneId)?.unchecked ?? 0) : s.unchecked;
  return (
    <div className="space-y-3 text-[12.5px]" data-testid="picture-checks">
      <RefreshWhileActive active={s.queued > 0} intervalMs={4000} />
      <p className="max-w-[80ch] text-muted">
        Before filming, an AI looks at each picture next to the main pictures of its people and place and the
        series style. It flags a picture in the wrong style, someone who doesn&apos;t look like themselves or
        is in the wrong outfit, an extra or missing person, a speaker who can&apos;t be seen, comic panels or
        a collage, and written words. It only advises: you choose what to redo, below.
      </p>
      <p data-testid="checks-summary">
        <span className="text-pass">{s.lookedRight} look right</span>
        {" · "}
        <span className={s.needALook ? "text-warn" : "text-muted"}>{s.needALook} need a look</span>
        {" · "}
        <span className="text-muted">{s.unchecked} not checked</span>
        {s.failed ? <span className="text-fail"> · {s.failed} could not be checked</span> : null}
        {s.queued ? <span className="text-muted"> · checking {s.queued}…</span> : null}
      </p>
      {s.failed && s.lastError ? (
        <p className="text-fail" data-testid="checks-error">
          {s.lastError}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <select
          className="!w-auto"
          value={sceneId}
          onChange={(e) => setSceneId(e.target.value)}
          aria-label="Which pictures"
          data-testid="checks-scene"
        >
          <option value="">Every scene ({s.unchecked + s.failed} to check)</option>
          {s.scenes.map((x) => (
            <option key={x.id} value={x.id}>
              Scene {x.number}: {x.heading} ({x.unchecked} to check)
            </option>
          ))}
        </select>
        <Button type="button" onClick={() => void ask()} disabled={busy} data-testid="checks-go">
          {busy ? "Working…" : toCheck ? `Check ${plural(toCheck, "picture")}` : "Check the pictures"}
        </Button>
        {s.queued ? (
          <Button
            type="button"
            variant="ghost"
            onClick={() => void run(() => stopPictureChecks(formOf()))}
            disabled={busy}
            data-testid="checks-stop"
          >
            Stop
          </Button>
        ) : null}
      </div>
      {asking ? (
        <div
          className="flex flex-wrap items-center gap-2 border border-line bg-panel2 p-2"
          data-testid="checks-confirm"
        >
          <span>
            Check {plural(asking.count, "picture")} for up to {usd(asking.priceUsd)}?
          </span>
          <Button type="button" size="sm" onClick={() => start(asking.priceUsd)} data-testid="checks-yes">
            Yes, check
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(null)}>
            Cancel
          </Button>
        </div>
      ) : null}
      <label className="flex max-w-[80ch] items-start gap-2">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={s.auto}
          disabled={busy}
          onChange={(e) =>
            void run(() => setPictureChecksAuto(formOf({ auto: e.target.checked ? "1" : "" })))
          }
          data-testid="checks-auto"
        />
        <span>
          Check every new picture on its own
          <span className="text-muted">
            {s.perPictureUsd != null ? ` (up to about ${usd(s.perPictureUsd)} a picture)` : ""}, when this
            page is open after it is made.
          </span>
        </span>
      </label>
      {message ? (
        <p
          className={message.ok ? "text-pass" : "text-fail"}
          role={message.ok ? "status" : "alert"}
          data-testid="checks-message"
        >
          {message.text}
        </p>
      ) : null}
    </div>
  );
}
