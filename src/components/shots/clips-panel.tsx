"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { filmRunStage, stageOf, type Stage } from "./film-run-stage";
import { Button } from "@/components/ui";
import { ZoomImage } from "@/components/zoom-image";
import { showsOwnerCost, userPrice } from "@/domain/pricing/user-price";
import { confirmNow } from "@/lib/confirm-now";
import { cn } from "@/lib/utils";
import { approveForFilming, filmShots, quoteClips, stopFilming } from "@/server/episode-clip-actions";
import type { ClipShot, EpisodeClipsState } from "@/server/episode-clips";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const usd = (n: number) => `$${n.toFixed(2)}`;
const secs = (ms: number) => `${ms % 1000 ? (ms / 1000).toFixed(1) : ms / 1000} s`;
/** 75 → "1:15" */
const clock = (seconds: number) => {
  const t = Math.max(0, Math.round(seconds));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
};
/** 150 → "about 2½ minutes"; 40 → "under a minute" */
const roughly = (seconds: number) => {
  if (seconds < 60) return "under a minute";
  const halves = Math.round(seconds / 30) / 2;
  const whole = Math.floor(halves);
  const text = `${whole || ""}${halves % 1 ? "½" : ""}`;
  return `about ${text} minute${halves > 1 ? "s" : ""}`;
};
const runKey = (episodeId: string) => `prism-film-run:${episodeId}`;

const SOURCE_TEXT = {
  set: "the length set on the shot",
  voices: "as long as its recorded lines",
  estimated: "estimated from its lines",
  silent: "no lines: 4 seconds",
} as const;

const STAGE_TEXT: Record<Stage, string> = {
  clip: "clip",
  making: "filming…",
  finishing: "finishing…",
  failed: "failed",
  stopped: "stopped",
  problem: "picture",
  voices: "needs voices",
  approve: "not approved",
  ready: "ready",
};

/** A clip: its first frame small; a click plays it large (Escape, the ✕ or a click outside closes it). */
function ClipPlayer({ url, poster, label }: { url: string; poster: string | null; label: string }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [open]);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="relative block w-full cursor-pointer p-0"
        title="Play the clip"
        data-testid="clips-play"
      >
        {poster ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={poster} alt="" loading="lazy" className="aspect-video w-full object-cover" />
        ) : (
          <div className="aspect-video w-full bg-black" />
        )}
        <span className="absolute inset-0 flex items-center justify-center text-2xl text-white drop-shadow">
          ▶
        </span>
      </button>
      {open
        ? createPortal(
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-6"
              role="dialog"
              aria-modal="true"
              aria-label={label}
              onClick={() => setOpen(false)}
              data-testid="clips-player"
            >
              <div
                className="flex max-h-full max-w-full flex-col items-center gap-2"
                onClick={(e) => e.stopPropagation()}
              >
                <video src={url} controls autoPlay className="max-h-[80vh] w-[min(90vw,960px)] bg-black" />
                <div className="flex items-center gap-3 text-[12.5px] text-white">
                  <span>{label}</span>
                  <button
                    type="button"
                    className="border border-white/40 px-2 py-0.5"
                    onClick={() => setOpen(false)}
                  >
                    ✕ Close
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

interface Asking {
  total: number;
  cost: number;
  items: Array<{ id: string; usd: number }>;
  seconds: number;
  checks: string[];
  tooLong: string[];
  skipped: string[];
}

/**
 * CLIPS FOR EVERY SHOT (docs/film-every-shot.md): each Shot's picture brought to life as its clip, at a length taken
 * from its recorded lines. 1. the creator approves the shots that are ready (free); 2. one price, one confirmation;
 * the clips start as slots free up; a finished clip becomes the Shot's clip.
 */
export function ClipsPanel({
  slug,
  episodeId,
  episodeSlug,
  scenes,
  engines,
  suggested,
  atOnce,
  activeInProject,
  typicalSeconds,
}: { slug: string; episodeId: string; episodeSlug: string } & EpisodeClipsState) {
  const router = useRouter();
  const [model, setModel] = useState(suggested);
  const [sceneId, setSceneId] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [checked, setChecked] = useState(false);
  // what was confirmed, at the price confirmed for each shot (sent again as slots free up; never re-priced upward)
  const [waiting, setWaiting] = useState<{
    model: string;
    sceneId: string;
    items: Array<{ id: string; usd: number }>;
    preSpend: boolean;
  } | null>(null);
  // what waits is kept for this tab too, so a reload (or leaving and coming back) never drops it: it is sent again from
  // where it was, at the price confirmed for it
  const waitKey = `prism-film-waiting:${episodeId}`;
  const restored = useRef(false);
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(waitKey) ?? "null") as {
        model?: unknown;
        sceneId?: unknown;
        items?: unknown;
        preSpend?: unknown;
      } | null;
      if (saved && typeof saved.model === "string" && Array.isArray(saved.items) && saved.items.length) {
        const items = saved.items.filter(
          (x): x is { id: string; usd: number } =>
            !!x &&
            typeof (x as { id?: unknown }).id === "string" &&
            typeof (x as { usd?: unknown }).usd === "number",
        );
        // read after the first paint (the server has no storage), as the other boxes do
        if (items.length)
          // eslint-disable-next-line react-hooks/set-state-in-effect
          setWaiting({
            model: saved.model,
            sceneId: typeof saved.sceneId === "string" ? saved.sceneId : "",
            items,
            preSpend: saved.preSpend === true,
          });
      }
    } catch {
      /* no storage here: what waits is kept while the page is open */
    }
    restored.current = true;
  }, [waitKey]);
  useEffect(() => {
    if (!restored.current) return;
    try {
      if (waiting?.items.length) sessionStorage.setItem(waitKey, JSON.stringify(waiting));
      else sessionStorage.removeItem(waitKey);
    } catch {
      /* kept while the page is open */
    }
  }, [waiting, waitKey]);

  // the shots asked for in this run (kept for this tab, so a reload still shows the run's progress)
  const [run, setRun] = useState<string[]>([]);
  // when this run was started: a failed or stopped try from BEFORE it is an old result, not this run's
  const [runAt, setRunAt] = useState(0);
  // shots this run could not start, with why (said on their tile, never shown as an old failure)
  const [notStarted, setNotStarted] = useState<Record<string, string>>({});
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(runKey(episodeId)) ?? "[]") as unknown;
      // read after the first paint (the server has no storage), as the other boxes do
      // older pages kept a bare list of ids; now { ids, at }
      const ids = Array.isArray(saved) ? saved : ((saved as { ids?: unknown })?.ids ?? []);
      const at = Array.isArray(saved) ? 0 : Number((saved as { at?: unknown })?.at) || 0;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (Array.isArray(ids)) setRun(ids.filter((x): x is string => typeof x === "string"));
      setRunAt(at);
    } catch {
      /* no storage here: the run is shown from what the server says is being filmed */
    }
  }, [episodeId]);
  const remember = (ids: string[]) => {
    // called from a press (an event), never while rendering
    // eslint-disable-next-line react-hooks/purity
    const at = ids.length ? Date.now() : 0;
    setRun(ids);
    setRunAt(at);
    setNotStarted({});
    try {
      sessionStorage.setItem(runKey(episodeId), JSON.stringify({ ids, at }));
    } catch {
      /* the run is still shown until the page is left */
    }
  };
  // STOP: what waits its turn here is dropped (never sent, never charged); what the server has is cancelled there
  const [stopping, setStopping] = useState(false);
  const stop = async (shotIds: string[] | null) => {
    setStopping(true);
    setWaiting((w) =>
      !w || !shotIds ? null : { ...w, items: w.items.filter((x) => !shotIds.includes(x.id)) },
    );
    try {
      const form = new FormData();
      form.set("projectSlug", slug);
      form.set("episodeId", episodeId);
      if (shotIds) form.set("shotIds", shotIds.join(","));
      const r = await stopFilming(form);
      setMessage(r.ok ? { ok: true, text: r.message ?? "Stopped." } : { ok: false, text: r.error });
      router.refresh();
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setStopping(false);
    }
  };
  // a clock for the elapsed times while something is being filmed
  const [now, setNow] = useState(() => Date.now());
  const filmingNow = scenes.some((sc) => sc.shots.some((x) => x.making));
  useEffect(() => {
    if (!filmingNow) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [filmingNow]);

  const inScope = scenes.filter((s) => !sceneId || s.id === sceneId).flatMap((s) => s.shots);
  const all = scenes.flatMap((s) => s.shots);
  const count = (stage: Stage, list = inScope) => list.filter((s) => stageOf(s) === stage).length;
  const busyCount = all.filter((s) => s.making || s.finishing).length;
  const active = busyCount > 0 || !!waiting?.items.length;
  const filmable = inScope.filter((s) => ["ready", "failed", "stopped"].includes(stageOf(s)));
  const engineLabel = engines.find((e) => e.value === model)?.label ?? model;

  const formOf = (extra: Record<string, string> = {}) => {
    const form = new FormData();
    form.set("projectSlug", slug);
    form.set("episodeId", episodeId);
    if (sceneId) form.set("sceneId", sceneId);
    for (const [k, v] of Object.entries(extra)) form.set(k, v);
    return form;
  };

  // what was confirmed and waits for a free slot is sent again every few seconds, one request at a time
  const inFlight = useRef(false);
  const lastTry = useRef(0);
  useEffect(() => {
    if (!waiting?.items.length || inFlight.current) return;
    if (Date.now() - lastTry.current < 3000) return;
    if (atOnce - activeInProject <= 0) return;
    lastTry.current = Date.now();
    inFlight.current = true;
    const form = new FormData();
    form.set("projectSlug", slug);
    form.set("episodeId", episodeId);
    form.set("model", waiting.model);
    if (waiting.sceneId) form.set("sceneId", waiting.sceneId);
    form.set("shotIds", waiting.items.map((x) => x.id).join(","));
    form.set("preSpend", waiting.preSpend ? "1" : "");
    // the total confirmed for what waits: the server refuses to start anything that now costs more
    form.set("confirmedTotalUsd", waiting.items.reduce((t, x) => t + x.usd, 0).toFixed(4));
    void (async () => {
      try {
        const r = await filmShots(form);
        if (!r.ok) {
          setMessage({ ok: false, text: `Not started: ${r.error}` });
          setWaiting(null);
          return;
        }
        const done = new Set([...r.started, ...r.skipped.map((x) => x.id)]);
        if (r.skipped.length)
          setNotStarted((n) => ({ ...n, ...Object.fromEntries(r.skipped.map((x) => [x.id, x.why])) }));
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

  const approve = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await approveForFilming(formOf());
      setMessage(r.ok ? { ok: true, text: r.message ?? "Approved." } : { ok: false, text: r.error });
      if (r.ok) router.refresh();
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(false);
    }
  };

  const start = (a: Asking, preSpend: boolean) => {
    setAsking(null);
    setChecked(false);
    lastTry.current = 0;
    setWaiting({ model, sceneId, items: a.items, preSpend });
    remember(a.items.map((x) => x.id));
    // the progress box says what is being filmed
    setMessage(null);
  };

  const ask = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const q = await quoteClips(formOf({ model }));
      if (!q.ok) {
        setMessage({ ok: false, text: q.error });
        return;
      }
      if (!q.shots.length) {
        setMessage({ ok: false, text: `Nothing to film. ${q.skipped.map((x) => x.why).join(" ")}`.trim() });
        return;
      }
      const code = (id: string) => all.find((s) => s.id === id)?.code ?? "";
      const a: Asking = {
        total: q.shots.reduce((s, x) => s + (userPrice(x.usd) ?? 0), 0),
        cost: q.shots.reduce((s, x) => s + x.usd, 0),
        items: q.shots.map((x) => ({ id: x.id, usd: x.usd })),
        seconds: q.shots.reduce((s, x) => s + x.ms, 0),
        checks: q.shots.flatMap((x) => x.checks.map((c) => `${code(x.id)}: ${c}`)),
        tooLong: q.shots.filter((x) => x.tooLong).map((x) => code(x.id)),
        skipped: q.skipped.map((x) => x.why),
      };
      // a page with checks to confirm always asks on the page itself (a tick, not a dialog)
      const answer = a.checks.length
        ? null
        : confirmNow(`Film ${plural(a.items.length, "shot")} with ${engineLabel} for ${usd(a.total)}?`);
      if (answer === null) setAsking(a);
      else if (answer) start(a, false);
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(false);
    }
  };

  const approveCount = count("approve");
  const voicesCount = count("voices");
  const problemCount = count("problem");
  const clipCount = count("clip", all);

  // this run's progress: the shots asked for (or, after the run is forgotten, those the server says are being made)
  const byId = new Map(all.map((x) => [x.id, x]));
  const runShots = (run.length ? run : all.filter((x) => x.making || x.finishing).map((x) => x.id))
    .map((id) => byId.get(id))
    .filter((x): x is ClipShot => !!x);
  const waitingIds = new Set(waiting?.items.map((x) => x.id) ?? []);
  const runIds = new Set(run);
  // what each shot of the run is now, for this run: an old failure or stop (from before the run) is not this run's,
  // a shot the server just took counts as about to start until the page catches up, and a shot this run could not
  // start says why
  const runStageOf = (x: ClipShot) => filmRunStage(x, { waitingIds, notStarted, runAt });
  const runStages = runShots.map(runStageOf);
  const n = (k: ReturnType<typeof runStageOf>) => runStages.filter((s) => s === k).length;
  const progress = {
    total: runShots.length,
    done: runShots.filter((x) => x.clip && !x.clip.outOfDate).length,
    filming: runShots.filter((x) => (x.making && !x.queued) || x.finishing).length,
    queued: runShots.filter((x) => x.making && x.queued).length + n("sending"),
    waiting: n("waiting"),
    failed: n("failed"),
    stopped: n("stopped"),
    notStarted: n("notStarted"),
  };
  const typical = typicalSeconds[model] ?? null;

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="clips">
      <RefreshWhileActive active={active} intervalMs={4000} />
      <p className="max-w-[80ch] text-muted">
        Each shot&apos;s picture is brought to life as its clip: the picture is the clip&apos;s first frame,
        and the clip is as long as the shot&apos;s recorded lines (at least 2 seconds; 4 for a shot with
        none), rounded up to a length the engine makes. Video engines don&apos;t move mouths to the recorded
        words.
      </p>

      <div className="flex flex-wrap items-center gap-2">
        {engines.length > 0 ? (
          <select
            className="!w-auto"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            aria-label="Video engine"
            data-testid="clips-engine"
          >
            {engines.map((e) => (
              <option key={e.value} value={e.value}>
                {e.label}
                {e.value === suggested ? " (suggested)" : ""}
              </option>
            ))}
          </select>
        ) : (
          <span className="text-warn">No video engine is available on this site.</span>
        )}
        <select
          className="!w-auto"
          value={sceneId}
          onChange={(e) => setSceneId(e.target.value)}
          aria-label="Which scenes"
          data-testid="clips-scene"
        >
          <option value="">Every scene</option>
          {scenes.map((s) => (
            <option key={s.id} value={s.id}>
              Scene {s.number}: {s.heading}
            </option>
          ))}
        </select>
        <span className="text-muted" data-testid="clips-summary">
          {plural(clipCount, "shot")} of {all.length} {clipCount === 1 ? "has" : "have"} a clip
          {busyCount ? ` · ${busyCount} being filmed` : ""}
          {waiting?.items.length ? ` · ${waiting.items.length} waiting their turn` : ""}
        </span>
      </div>

      {voicesCount || problemCount ? (
        <p className="text-muted" data-testid="clips-not-yet">
          {voicesCount ? (
            <>
              {plural(voicesCount, "shot")} with lines wait{voicesCount === 1 ? "s" : ""} for their voices: a
              clip needs each line recorded (
              <Link
                className="text-accent hover:underline"
                href={`/projects/${slug}/voices?ep=${episodeSlug}`}
              >
                Voices
              </Link>
              ).{" "}
            </>
          ) : null}
          {problemCount
            ? `${plural(problemCount, "shot")} need${problemCount === 1 ? "s" : ""} a current picture first.`
            : null}
        </p>
      ) : null}

      {approveCount ? (
        <div className="max-w-[80ch] space-y-1.5 border border-line p-2" data-testid="clips-approve-box">
          <p>
            <span className="font-medium">1. Approve the shots for filming (free).</span>{" "}
            <span className="text-muted">
              A clip is a shot&apos;s finished take, so Prism asks you to sign off first: approving says each
              shot&apos;s picture, who is in it and its lines are right. You can still change a shot
              afterwards.
            </span>
          </p>
          <Button
            type="button"
            size="sm"
            onClick={() => void approve()}
            disabled={busy}
            data-testid="clips-approve"
          >
            Approve {plural(approveCount, "shot")}
          </Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          onClick={() => void ask()}
          disabled={busy || !model || filmable.length === 0}
          data-testid="clips-film"
        >
          {busy
            ? "Working out the price…"
            : filmable.length
              ? `${approveCount ? "2. " : ""}Film ${plural(filmable.length, "shot")}`
              : "Nothing to film right now"}
        </Button>
        {clipCount ? (
          <Link
            className="text-accent hover:underline"
            href={`/projects/${slug}/episodes/${episodeSlug}/edit`}
            data-testid="clips-edit"
          >
            Put the clips together in the episode edit
          </Link>
        ) : null}
      </div>

      {asking ? (
        <div
          className="max-w-[80ch] space-y-1.5 border border-line bg-panel2 p-2"
          data-testid="clips-confirm"
        >
          <p>
            Film {plural(asking.items.length, "shot")} ({secs(asking.seconds)} of video) with {engineLabel}{" "}
            for <span className="font-medium">{usd(asking.total)}</span>?
          </p>
          {asking.tooLong.length ? (
            <p className="text-warn">
              More is said than the longest clip this engine makes in {asking.tooLong.join(", ")}: those clips
              end before their lines do.
            </p>
          ) : null}
          {asking.checks.length ? (
            <div className="space-y-1">
              <p className="text-warn">Before spending, check:</p>
              <ul className="list-disc pl-5 text-[12px]">
                {asking.checks.slice(0, 8).map((c) => (
                  <li key={c}>{c}</li>
                ))}
                {asking.checks.length > 8 ? <li>and {asking.checks.length - 8} more</li> : null}
              </ul>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={(e) => setChecked(e.target.checked)}
                  data-testid="clips-checks-ok"
                />
                I&apos;ve read these and want to film anyway
              </label>
            </div>
          ) : null}
          {asking.skipped.length ? (
            <p className="text-muted">Not filmed: {asking.skipped.slice(0, 4).join(" ")}</p>
          ) : null}
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              onClick={() => start(asking, asking.checks.length > 0)}
              disabled={asking.checks.length > 0 && !checked}
              data-testid="clips-yes"
            >
              Yes, film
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

      {progress.total ? (
        <FilmProgress
          {...progress}
          typical={typical}
          onClear={
            progress.done + progress.failed + progress.stopped + progress.notStarted >= progress.total &&
            run.length
              ? () => remember([])
              : null
          }
          onStop={
            progress.filming + progress.queued + progress.waiting > 0 && !stopping
              ? () => void stop(null)
              : null
          }
        />
      ) : null}

      {message ? (
        <p
          className={message.ok ? "text-pass" : "text-fail"}
          role={message.ok ? "status" : "alert"}
          data-testid="clips-message"
        >
          {message.text}
        </p>
      ) : null}

      <div className="space-y-2">
        {scenes
          .filter((s) => !sceneId || s.id === sceneId)
          .map((scene) => (
            <section key={scene.id}>
              <h4 className="mb-1 text-[11.5px] text-muted">
                <span className="mr-1.5 font-mono">{scene.number}</span>
                {scene.heading}
              </h4>
              <div className="flex flex-wrap gap-1.5">
                {scene.shots.map((s) => {
                  const stage = stageOf(s);
                  const length = s.lengths[model];
                  return (
                    <div
                      key={s.id}
                      className={cn("w-32 border", stage === "clip" ? "border-pass/60" : "border-line")}
                      data-testid="clips-shot"
                      data-shot={s.code}
                      data-stage={stage}
                    >
                      {s.clip?.url ? (
                        <ClipPlayer url={s.clip.url} poster={s.pictureUrl} label={`${s.code} · ${s.title}`} />
                      ) : s.pictureUrl ? (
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
                      {s.making && s.startedAt ? (
                        <ShotTimer
                          elapsed={(now - Date.parse(s.startedAt)) / 1000}
                          typical={typical}
                          queued={s.queued}
                        />
                      ) : null}
                      <div className="flex items-center gap-1 px-1 py-0.5 text-[11px]">
                        <Link
                          href={s.href}
                          className="font-mono hover:underline"
                          aria-label={`Open shot ${s.code}`}
                        >
                          {s.code}
                        </Link>
                        <span
                          className={cn(
                            "ml-auto",
                            stage === "clip" ? "text-pass" : stage === "failed" ? "text-fail" : "text-muted",
                          )}
                          title={
                            runIds.has(s.id) && notStarted[s.id]
                              ? `Not started: ${notStarted[s.id]}`
                              : stage === "problem"
                                ? (s.problem ?? "")
                                : stage === "clip" && s.clip?.outOfDate
                                  ? "The shot changed after this clip was made"
                                  : length
                                    ? `${secs(length.ms)}: ${SOURCE_TEXT[length.source]}`
                                    : ""
                          }
                        >
                          {stage === "clip" && s.clip?.outOfDate
                            ? "out of date"
                            : stage === "making" && s.queued
                              ? "about to start"
                              : runIds.has(s.id) && waitingIds.has(s.id)
                                ? "waiting its turn"
                                : runIds.has(s.id) && notStarted[s.id]
                                  ? "not started"
                                  : runIds.has(s.id) && runStageOf(s) === "sending"
                                    ? "about to start"
                                    : STAGE_TEXT[stage]}
                          {stage === "ready" || stage === "failed" || stage === "stopped"
                            ? length
                              ? ` · ${secs(length.ms)}`
                              : ""
                            : ""}
                        </span>
                        {s.making || waiting?.items.some((x) => x.id === s.id) ? (
                          <button
                            type="button"
                            className="text-fail hover:underline disabled:opacity-40"
                            disabled={stopping}
                            onClick={() => void stop([s.id])}
                            aria-label={`Stop filming ${s.code}`}
                            data-testid="clips-stop-shot"
                          >
                            Stop
                          </button>
                        ) : null}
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

/**
 * The run's progress: one bar, its parts the shots filmed, being filmed, and waiting their turn; then how long a clip
 * usually takes with this engine here (only when there is a finished clip to go by).
 */
function FilmProgress({
  total,
  done,
  filming,
  queued,
  waiting,
  failed,
  stopped,
  notStarted,
  typical,
  onClear,
  onStop,
}: {
  total: number;
  done: number;
  filming: number;
  queued: number;
  waiting: number;
  failed: number;
  stopped: number;
  /** asked for in this run, but the server would not start them (the tile says why) */
  notStarted: number;
  typical: number | null;
  onClear: (() => void) | null;
  /** stops every clip of the run still being filmed or waiting (null: nothing to stop) */
  onStop: (() => void) | null;
}) {
  const finished = done + failed + stopped + notStarted >= total;
  const pct = (n: number) => `${(n / total) * 100}%`;
  const parts = [
    done ? `${done} done` : "",
    filming ? `${filming} being filmed` : "",
    queued ? `${queued} about to start` : "",
    waiting ? `${waiting} waiting for a free slot` : "",
    failed ? `${failed} failed` : "",
    stopped ? `${stopped} stopped` : "",
    notStarted ? `${notStarted} not started (see the shot)` : "",
  ].filter(Boolean);
  return (
    <div
      className="max-w-[80ch] space-y-1.5 border border-line p-2"
      role="status"
      aria-live="polite"
      data-testid="clips-progress"
      data-done={done}
      data-total={total}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium">
          {finished
            ? failed || stopped
              ? `Filmed ${done} of ${total} shots.`
              : `✓ ${plural(total, "shot")} filmed.`
            : `Filming ${plural(total, "shot")}: ${done} of ${total} done`}
        </span>
        {onStop ? (
          <Button type="button" size="sm" variant="ghost" onClick={onStop} data-testid="clips-stop">
            Stop filming
          </Button>
        ) : null}
        {onClear ? (
          <button type="button" className="text-[11.5px] text-accent hover:underline" onClick={onClear}>
            Hide
          </button>
        ) : null}
      </div>
      <div
        className="flex h-2.5 w-full overflow-hidden rounded-[2px] bg-panel2"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        aria-label="Shots filmed"
      >
        <div className="bg-pass transition-[width] duration-500" style={{ width: pct(done) }} />
        <div className="animate-pulse bg-accent motion-reduce:animate-none" style={{ width: pct(filming) }} />
        <div className="bg-accent/35" style={{ width: pct(queued) }} />
        <div className="bg-fail/70" style={{ width: pct(failed) }} />
        <div className="bg-line2" style={{ width: pct(stopped) }} />
      </div>
      <p className="text-[11.5px] text-muted" data-testid="clips-progress-parts">
        {parts.join(" · ")}
        {!finished
          ? typical
            ? `. A clip usually takes ${roughly(typical)} with this engine; the engine may film them one after another. You can leave this page: what was started keeps going, and what waits its turn is sent while the page is open. Stop filming drops what has not started (never charged) and asks the engine to stop the rest (it may charge for what it has done).`
            : ". No clip has been filmed with this engine here yet, so there is no time estimate. Keep this page open until every shot has started."
          : failed || stopped
            ? ". Press Film again to film the failed or stopped ones."
            : ""}
      </p>
    </div>
  );
}

/** One shot being filmed: the time since it started, against how long a clip usually takes with this engine. */
function ShotTimer({
  elapsed,
  typical,
  queued,
}: {
  elapsed: number;
  typical: number | null;
  queued: boolean;
}) {
  const share = typical && !queued ? Math.min(elapsed / typical, 0.95) : null;
  const slow = !!typical && !queued && elapsed > typical * 1.5;
  return (
    <div className="px-1 pt-0.5" data-testid="clips-timer">
      {share !== null ? (
        <div className="h-1 w-full overflow-hidden bg-panel2">
          <div
            className="h-full bg-accent transition-[width] duration-1000"
            style={{ width: `${share * 100}%` }}
          />
        </div>
      ) : null}
      <div
        className={cn("text-[10.5px]", slow ? "text-warn" : "text-muted")}
        title={
          queued
            ? "Waiting for Prism to send it to the engine"
            : typical
              ? `Usually about ${clock(typical)} with this engine here${slow ? "; this one is taking longer" : ""}`
              : "No clip has been filmed with this engine here yet"
        }
      >
        {clock(elapsed)}
        {typical && !queued ? ` of ~${clock(typical)}` : ""}
      </div>
    </div>
  );
}
