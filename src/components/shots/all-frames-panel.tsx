"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { MakingProgress } from "@/components/images/making-progress";
import { RefreshWhileActive } from "@/components/images/refresh-while-active";
import { Button } from "@/components/ui";
import {
  afterSend,
  nextToSend,
  PAUSE_AFTER,
  resumeRun,
  runPace,
  settleRun,
  type PictureRun,
  type RunShot,
} from "@/domain/picture-run";
import { PRICE_MULTIPLIER, showsOwnerCost, userPrice } from "@/domain/pricing/user-price";
import { confirmNow } from "@/lib/confirm-now";
import { cn } from "@/lib/utils";
import { ZoomImage } from "@/components/zoom-image";
import type { ActionResult } from "@/server/action-result";
import { makeEpisodeFrames, readyEpisodeScene, swapShotPerson } from "@/server/episode-frame-actions";
import type { CastCheck, EpisodeFrameShot, EpisodeFramesState, OutfitFix } from "@/server/episode-frames";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const usd = (n: number) => `$${n.toFixed(2)}`;

/**
 * The run of pictures the creator confirmed: the ones that have not started yet (the project had no free slot for
 * them, or the engine asked for a pause), and the ones it started that are not settled (see domain/picture-run.ts).
 */
type Waiting = PictureRun;
const storeKey = (slug: string, episodeId: string) => `prism-shot-pictures-waiting:${slug}:${episodeId}`;
/** What was confirmed is started for this long; a tab found again later asks anew instead of spending on its own. */
const KEEP_WAITING_MS = 6 * 60 * 60 * 1000;
const clock = () => Date.now();

/** Where a Shot's picture stands, as this page shows it. */
type Kind =
  | "making"
  | "done"
  | "waiting"
  | "choose" // finished pictures wait on the Shot for the creator's choice
  | "blocked" // something only the creator can settle (someone has no outfit)
  | "details" // the details step has not been run for it yet
  | "engine" // it cannot be made with the engine chosen
  | "ready";

const LABEL: Record<Exclude<Kind, "making" | "done">, string> = {
  waiting: "waiting for a slot",
  choose: "choose on the shot",
  blocked: "can't be drawn yet",
  details: "needs details",
  engine: "not with this engine",
  ready: "no picture yet",
};

/** In the list of who could be in the Shots instead: nobody (the person is taken out of them). */
const NOBODY = "nobody";

type Step =
  | { kind: "details" | "make"; question: string }
  // someone with no outfit, or a part to check: `instead` is put in their Shots (NOBODY: they are taken out).
  // `only`: in the Shots the row names and no others (a part is checked Scene by Scene)
  | { kind: "swap"; question: string; fix: OutfitFix; instead: string; only: boolean };

/** The parts the creator said are right where they are (`CastCheck.key`), kept in this browser. */
const okKey = (slug: string, episodeId: string) => `prism-shot-cast-ok:${slug}:${episodeId}`;

/** "13A", "13A and 13B", "13A, 13B and 13C"; a long list is counted instead. */
const codeList = (shots: ReadonlyArray<{ code: string }>) =>
  shots.length > 6
    ? `${shots.length} shots`
    : shots.length <= 1
      ? (shots[0]?.code ?? "")
      : `${shots
          .slice(0, -1)
          .map((s) => s.code)
          .join(", ")} and ${shots[shots.length - 1]!.code}`;

/**
 * A picture for every Shot of the Episode (its Production Frame), like All locations, All characters, All looks and All
 * shots: 1) the few details a picture needs are filled in for every Shot, free, in one go; 2) one picture per Shot is
 * made, all for one total price and one confirmation, each shown with its progress. Pictures that do not fit in the
 * project's free slots wait here and start on their own while the page is open. A finished picture becomes its Shot's
 * picture; one already chosen is never replaced.
 */
export function AllFramesPanel({
  slug,
  episodeId,
  scenes,
  details,
  engines,
  suggested,
  prices,
  problems,
  placeLeftOut,
  outfitFixes,
  castChecks,
  atOnce,
  activeInProject,
  refusing,
}: { slug: string; episodeId: string } & EpisodeFramesState) {
  const router = useRouter();
  const [engine, setEngine] = useState(
    engines.find((e) => e.value === suggested)?.value ??
      engines.find((e) => !e.test)?.value ??
      engines[0]?.value ??
      "",
  );
  const chosen = engines.find((e) => e.value === engine);
  const [weather, setWeather] = useState(details.weather);
  const [unpicked, setUnpicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"details" | "make" | "swap" | null>(null);
  // who the creator chose to put in a person's Shots instead (by that person; unset: the one suggested, if any)
  const [picks, setPicks] = useState<Record<string, string>>({});
  // what the last such change did, or why it was not done
  const [fixed, setFixed] = useState<{ ok: boolean; text: string } | null>(null);
  // the parts to check that the creator said are right where they are
  const [okParts, setOkParts] = useState<string[]>([]);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  // `live`: it says what is being made, so it goes once nothing is being made or waiting any more
  const [message, setMessage] = useState<{ ok: boolean; text: string; live?: boolean } | null>(null);
  const [filled, setFilled] = useState<string | null>(null);
  // a confirmation asked in the page, when the browser's own dialogs are blocked
  const [asking, setAsking] = useState<Step | null>(null);

  // what waits for a free slot: kept for this tab, so a reload goes on with it
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(storeKey(slug, episodeId));
      const w = raw ? (JSON.parse(raw) as Waiting) : null;
      if (
        w &&
        Array.isArray(w.items) &&
        (w.items.length || Object.keys(w.started ?? {}).length) &&
        clock() - (w.at ?? 0) < KEEP_WAITING_MS
      )
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setWaiting(w);
    } catch {
      /* nothing kept */
    }
    try {
      const kept = JSON.parse(localStorage.getItem(okKey(slug, episodeId)) ?? "[]") as unknown;
      if (Array.isArray(kept)) setOkParts(kept.filter((k): k is string => typeof k === "string"));
    } catch {
      /* nothing kept */
    }
    setLoaded(true);
  }, [slug, episodeId]);
  const keepOk = (keys: string[]) => {
    setOkParts(keys);
    try {
      if (keys.length) localStorage.setItem(okKey(slug, episodeId), JSON.stringify(keys));
      else localStorage.removeItem(okKey(slug, episodeId));
    } catch {
      /* storage unavailable: it is remembered for this page only */
    }
  };
  useEffect(() => {
    if (!loaded) return;
    try {
      if (waiting) sessionStorage.setItem(storeKey(slug, episodeId), JSON.stringify(waiting));
      else sessionStorage.removeItem(storeKey(slug, episodeId));
    } catch {
      /* storage unavailable: what waits lives only in this page */
    }
  }, [loaded, waiting, slug, episodeId]);

  // pictures just started: shown as starting at once, until the page's next read shows where each one is
  const [startedNow, setStartedNow] = useState<{ ids: string[]; at: string } | null>(null);
  const seen = useRef(scenes);
  useEffect(() => {
    if (seen.current === scenes) return;
    seen.current = scenes;
    setStartedNow(null);
  }, [scenes]);

  // pressing Stop while a request is on its way: what that request reports as still waiting is not queued again
  const stops = useRef(0);
  const send = useCallback(
    async (w: Pick<Waiting, "model" | "at" | "items">) => {
      const stopsBefore = stops.current;
      const form = new FormData();
      form.set("projectSlug", slug);
      form.set("episodeId", episodeId);
      form.set("model", w.model);
      form.set("shotIds", w.items.map((i) => i.id).join(","));
      form.set("confirmedTotalUsd", w.items.reduce((s, i) => s + i.costUsd, 0).toFixed(4));
      // each Shot's failed try as read before sending: a failure seen again later is then not taken for a new one
      const failedBefore = new Map(scenes.flatMap((sc) => sc.shots.map((x) => [x.id, x.failedTry] as const)));
      const res = await makeEpisodeFrames(form);
      if (!res.ok) {
        setWaiting(null);
        return res;
      }
      const stopped = stops.current !== stopsBefore;
      // what waited beside this request (confirmed earlier, with the same engine) keeps its place; what started is
      // watched until it has its picture (see domain/picture-run.ts)
      setWaiting((prev) =>
        stopped ? prev : afterSend(prev, w, res, (id) => failedBefore.get(id) ?? null, clock()),
      );
      if (res.started.length) {
        seen.current = scenes;
        setStartedNow((s) => ({
          ids: [...(s?.ids ?? []), ...res.started],
          at: s?.at ?? new Date().toISOString(),
        }));
      }
      return res;
    },
    [slug, episodeId, scenes],
  );

  // what waits is sent again every few seconds while the page is open and the project has a free slot. One request
  // at a time (`inFlight`), the creator's own press of Make included: each is answered from what the one before did.
  const lastTry = useRef(0);
  const inFlight = useRef(false);
  useEffect(() => {
    if (!waiting || inFlight.current || busy) return;
    if (clock() - lastTry.current < 4000) return;
    // confirmed too long ago (see the timer below): nothing more is started on its account
    if (clock() - waiting.at >= KEEP_WAITING_MS) return;
    // not while the engine is turning pictures away, nor in the pause after that; then one at a time
    const next = nextToSend(waiting, { activeInProject, atOnce, refusing, now: clock() });
    if (!next.send) return;
    lastTry.current = clock();
    inFlight.current = true;
    // (the state `send` sets is set when the server has answered, not within this effect)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void send({ model: waiting.model, at: waiting.at, items: next.send })
      .then((r) => {
        if (!r.ok) setMessage({ ok: false, text: `Not started: ${r.error}` });
        else if (r.skipped.length)
          setMessage({
            ok: false,
            text: `Not started: ${r.skipped
              .slice(0, 3)
              .map((x) => x.why)
              .join("; ")}${r.skipped.length > 3 ? ` (and ${r.skipped.length - 3} more)` : ""}.`,
          });
      })
      .catch(() => {
        /* a network blip: what waits stays, and the next refresh tries again */
      })
      .finally(() => {
        inFlight.current = false;
      });
  });

  // each new read of the Shots is taken into the run once: a picture it started that is made is settled, one the
  // engine turned away goes back in the queue (and the run pauses, then goes on one at a time)
  const settledRead = useRef<unknown>(null);
  useEffect(() => {
    if (!loaded || !waiting || settledRead.current === scenes) return;
    settledRead.current = scenes;
    const shots: RunShot[] = scenes.flatMap((sc) =>
      sc.shots.map((x) => ({
        id: x.id,
        making: !!x.making,
        done: !!x.picture || x.settle,
        failedTry: x.failedTry,
        refused: x.refused,
      })),
    );
    const settled = settleRun(waiting, { shots, refusing, now: clock() });
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (settled.run !== waiting) setWaiting(settled.run);
  }, [loaded, waiting, scenes, refusing]);

  // what was confirmed is not started for ever: after a while the queue is dropped and the creator is asked anew
  useEffect(() => {
    if (!waiting) return;
    const t = setTimeout(() => setWaiting(null), Math.max(0, waiting.at + KEEP_WAITING_MS - clock()));
    return () => clearTimeout(t);
  }, [waiting]);

  const waitingIds = new Set(waiting?.items.map((i) => i.id) ?? []);
  const startedIds = new Set(startedNow?.ids ?? []);
  const costOf = (id: string) => prices[engine]?.[id] ?? null;
  const kindOf = (s: EpisodeFrameShot): Kind =>
    s.making || startedIds.has(s.id)
      ? "making"
      : s.picture
        ? "done"
        : waitingIds.has(s.id)
          ? "waiting"
          : s.settle
            ? "choose"
            : s.blockers.length
              ? "blocked"
              : s.needsDetails
                ? "details"
                : costOf(s.id) == null
                  ? "engine"
                  : "ready";

  const all = scenes.flatMap((sc) => sc.shots.map((s) => ({ ...s, scene: sc, kind: kindOf(s) })));
  const count = (k: Kind) => all.filter((s) => s.kind === k).length;
  const madeCount = count("done");
  const makingCount = count("making");
  const waitingCount = count("waiting");
  const blocked = all.filter((s) => s.kind === "blocked");
  const failed = all.filter((s) => s.failed && s.kind === "ready");
  const toMake = all.filter((s) => s.kind === "ready" && !unpicked.has(s.scene.id));
  const pickableScenes = scenes.filter((sc) =>
    all.some((s) => s.scene.id === sc.id && s.kind === "ready"),
  ).length;
  const cost = toMake.reduce((n, s) => n + (costOf(s.id) ?? 0), 0);
  // each picture's own price (three times its cost, in whole cents), added up: what is charged, picture by picture
  const price = toMake.reduce((n, s) => n + (userPrice(costOf(s.id)) ?? 0), 0);
  const priceLabel = chosen?.paid ? usd(price) : "free";
  // pictures the engine would draw without any picture of their place (it takes none, or the essential pictures of
  // the people in the shot fill it): said before they are made, since making them here accepts it for every one of
  // them (a test pattern is not drawn from anything)
  const leftOut = placeLeftOut[engine];
  const placeless =
    chosen && !chosen.test && leftOut ? toMake.filter((s) => leftOut.shotIds.includes(s.id)).length : 0;
  const placelessWho =
    placeless === toMake.length
      ? placeless === 1
        ? "This picture is"
        : `All ${placeless} of these pictures are`
      : `${placeless} of these ${toMake.length} pictures ${placeless === 1 ? "is" : "are"}`;
  const placelessWhy = !leftOut?.takesPlaces
    ? `${chosen?.label} takes no pictures of places`
    : `${chosen?.label} takes ${leftOut.limit ? `at most ${leftOut.limit}` : "only so many"} reference pictures, and each person's main picture and outfit come first`;
  // the parts still to check: not the ones the creator said are right (what was said earlier in this browser is read
  // once the page is up, so such a row shows for a moment first)
  const openChecks = castChecks.filter((c) => !okParts.includes(c.key));
  // the pictures about to be made that show such a part: said before they are paid for
  const unsure = new Set(openChecks.flatMap((c) => c.shots.map((x) => x.id)));
  const unsureToMake = toMake.filter((x) => unsure.has(x.id)).length;
  const unsureWho = [...new Set(openChecks.map((c) => c.name))].join(", ");
  // (a run that still watches a picture it started keeps the page reading until that picture is settled; one that
  // stopped trying is read again when the creator says to go on)
  const active = makingCount > 0 || !!startedNow || (!!waiting && !waiting.paused);
  // why the run is not going at its usual pace, when the engine is the reason
  const pace = runPace(waiting, refusing);
  const toFill = details.counts.shots;
  const toLock = details.looks.length + details.locations.length;
  const detailsLeft = details.sceneIds.length > 0;

  const fill = async () => {
    setAsking(null);
    setBusy("details");
    setMessage(null);
    setFilled(null);
    const ids = details.sceneIds;
    const done = [
      toFill ? `Filled in the details of ${plural(toFill, "shot")}` : "",
      toLock
        ? `locked ${[details.looks.length ? plural(details.looks.length, "look") : "", details.locations.length ? plural(details.locations.length, "location") : ""].filter(Boolean).join(" and ")}`
        : "",
    ]
      .filter(Boolean)
      .join(" and ");
    const refused: string[] = [];
    setProgress({ done: 0, total: ids.length });
    try {
      // Scene by Scene: each request is short, and a Scene that cannot be written does not hold back the others
      for (const [i, sceneId] of ids.entries()) {
        const form = new FormData();
        form.set("projectSlug", slug);
        form.set("episodeId", episodeId);
        form.set("sceneId", sceneId);
        form.set("weather", weather);
        if (i === ids.length - 1) form.set("last", "1");
        let r: ActionResult;
        try {
          r = await readyEpisodeScene(form);
        } catch {
          r = { ok: false, error: "It could not be done right now. Try again." };
        }
        if (!r.ok) refused.push(`Scene ${scenes.find((s) => s.id === sceneId)?.number ?? "?"}: ${r.error}`);
        setProgress({ done: i + 1, total: ids.length });
      }
      if (refused.length)
        setMessage({
          ok: false,
          text: `Not done: ${refused.slice(0, 3).join(" ")}${refused.length > 3 ? ` (and ${refused.length - 3} more)` : ""}`,
        });
      else if (done) setFilled(`${done.charAt(0).toUpperCase()}${done.slice(1)}.`);
    } finally {
      setBusy(null);
      setProgress(null);
      router.refresh();
    }
  };

  const make = async () => {
    setAsking(null);
    if (!chosen || toMake.length === 0) return;
    setBusy("make");
    setMessage(null);
    try {
      // after the request that is on its way, never beside it
      for (let i = 0; inFlight.current && i < 100; i++) await new Promise((r) => setTimeout(r, 100));
      inFlight.current = true;
      lastTry.current = clock();
      // what already waits stays in the queue beside these (see `send`)
      const res = await send({
        model: engine,
        at: clock(),
        items: toMake.map((s) => ({ id: s.id, costUsd: costOf(s.id) ?? 0 })),
      });
      setMessage(
        res.ok
          ? { ok: true, text: res.message, live: res.started.length + res.waiting.length > 0 }
          : { ok: false, text: res.error },
      );
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
    router.refresh();
  };

  const swap = async (fix: OutfitFix, instead: string, only: boolean) => {
    setAsking(null);
    setBusy("swap");
    setFixed(null);
    try {
      const form = new FormData();
      form.set("projectSlug", slug);
      form.set("episodeId", episodeId);
      form.set("characterId", fix.characterId);
      if (only) form.set("shotIds", fix.shots.map((x) => x.id).join(","));
      if (instead === NOBODY) form.set("takeOut", "1");
      else form.set("replacementId", instead);
      const res = await swapShotPerson(form);
      setFixed(
        res.ok ? { ok: true, text: res.message ?? "Done." } : { ok: false, text: `Not done: ${res.error}` },
      );
    } catch {
      setFixed({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(null);
    }
    router.refresh();
  };

  const go = (step: Step) =>
    void (step.kind === "swap"
      ? swap(step.fix, step.instead, step.only)
      : step.kind === "details"
        ? fill()
        : make());
  const run = (step: Step) => {
    if (busy) return;
    const answer = confirmNow(step.question);
    if (answer) go(step);
    else if (answer === null) setAsking(step);
  };
  const askSwap = (fix: OutfitFix, instead: string, only: boolean) => {
    const where = codeList(fix.shots);
    const these = fix.shots.length === 1 ? "this shot" : "these shots";
    const who = fix.choices.find((c) => c.id === instead);
    const stays = fix.lines
      ? ` ${fix.name}'s ${fix.lines === 1 ? "line" : `${fix.lines} lines`} in ${these} ${fix.lines === 1 ? "stays" : "stay"} ${fix.name}'s.`
      : "";
    // where the one chosen already is, nobody comes in: the person simply leaves
    const there = who?.already
      ? ` ${who.name} is already in ${who.already} of them: there ${fix.name} simply leaves.`
      : "";
    run({
      kind: "swap",
      fix,
      instead,
      only,
      question: who
        ? `Put ${who.name} in ${where} instead of ${fix.name}?${there} ${who.name} wears ${who.wears ? `"${who.wears}"` : "the outfit each scene calls for"} there${who.locks ? ", and that outfit is locked for the pictures like the others" : ""}.${stays} Free. Nothing else in ${these} changes.`
        : `Take ${fix.name} out of ${where}?${fix.alone ? ` ${fix.alone === fix.shots.length ? (fix.alone === 1 ? "It" : "They") : `${fix.alone} of them`} will then have nobody in frame.` : ""}${stays} Free. Nothing else in ${these} changes.`,
    });
  };
  const lockWords = [
    details.looks.length ? plural(details.looks.length, "look") : "",
    details.locations.length ? plural(details.locations.length, "location") : "",
  ]
    .filter(Boolean)
    .join(" and ");
  const askDetails = () =>
    run({
      kind: "details",
      question: `${[toFill ? `Fill in the missing details of ${plural(toFill, "shot")}` : "", toLock ? `${toFill ? "lock" : "Lock"} ${lockWords}` : ""].filter(Boolean).join(" and ")}? Free. Only empty fields are filled; nothing you wrote changes.`,
    });
  const askMake = () =>
    run({
      kind: "make",
      question: `Make a picture of ${plural(toMake.length, "shot")} with ${chosen?.label} for ${priceLabel}? ${chosen?.paid ? "Each picture is charged as it starts. " : ""}${placeless ? `${placelessWho} drawn without a picture of their place. ` : ""}${unsureToMake ? `${unsureToMake} of them ${unsureToMake === 1 ? "has" : "have"} ${unsureWho} in ${unsureToMake === 1 ? "it" : "them"}, still to be checked (step 1), and ${unsureToMake === 1 ? "is" : "are"} drawn as ${unsureToMake === 1 ? "it is" : "they are"}. ` : ""}They are made ${atOnce} at a time: keep this page open until they are done.`,
    });

  if (all.length === 0)
    return (
      <p className="text-[12.5px] text-muted" data-testid="all-frames-empty">
        No shots yet. Plan the shots of this episode first: each shot then gets its picture here.
      </p>
    );

  // a confirmation asked in the page (the browser's own dialogs are blocked), shown beside what it is about
  const confirmBox = asking ? (
    <div
      role="alertdialog"
      aria-label="Confirm"
      className="flex flex-wrap items-center gap-2 rounded-[3px] border border-accent/60 bg-accent/5 p-2"
      data-testid="all-frames-confirm"
    >
      <span className="max-w-[70ch]">{asking.question}</span>
      <Button type="button" variant="primary" onClick={() => go(asking)} data-testid="all-frames-yes">
        Yes, go ahead
      </Button>
      <button type="button" className="px-2 py-0.5 text-muted hover:text-fg" onClick={() => setAsking(null)}>
        Cancel
      </button>
    </div>
  ) : null;

  // the Shots a reason holds back, by reason
  const reasons = new Map<string, typeof blocked>();
  for (const s of blocked) for (const why of s.blockers) reasons.set(why, [...(reasons.get(why) ?? []), s]);
  const NO_OUTFIT = /no outfit \(look\) yet$/;
  // a reason with nothing to press for it here is settled on the Shot
  const settleOnShot = outfitFixes.length === 0 || [...reasons.keys()].some((why) => !NO_OUTFIT.test(why));

  /**
   * One person's row: who could be in their Shots instead, and the one press that does it. `check`: the part can be
   * drawn where it is and only looks to be in the wrong Scene; then taking it out is what is offered first when nobody
   * is suggested, and the creator can say it is right.
   */
  const fixRow = (f: OutfitFix, check: CastCheck | null) => {
    const id = check?.key ?? f.characterId;
    // (a choice that is no longer offered after a re-read falls back to the one suggested)
    const picked = picks[id];
    const instead =
      picked === NOBODY || f.choices.some((c) => c.id === picked)
        ? picked!
        : (f.suggested?.id ?? (check ? NOBODY : ""));
    const who = f.choices.find((c) => c.id === instead);
    const these = f.shots.length === 1 ? "this shot" : `these ${f.shots.length} shots`;
    const theShots = f.shots.length === 1 ? "the shot" : "the shots";
    return (
      <li
        key={id}
        className="space-y-1"
        data-testid={check ? "all-frames-check" : "all-frames-fix"}
        data-person={f.name}
        data-scene={check?.scene.number}
      >
        {check ? (
          <p className="max-w-[80ch]" data-testid="all-frames-check-reason">
            {check.reason} In {codeList(f.shots)}
            {check.wearsNow.length ? `, wearing ${check.wearsNow.map((w) => `“${w}”`).join(" and ")}` : ""}.
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex flex-wrap items-center gap-2">
            <span>{check ? "Who should it be?" : `Who is ${f.name} in ${codeList(f.shots)}?`}</span>
            <select
              value={instead}
              onChange={(e) => setPicks((p) => ({ ...p, [id]: e.target.value }))}
              className="!w-auto"
              disabled={busy !== null}
              data-testid="all-frames-fix-who"
            >
              {f.suggested || check ? null : <option value="">Choose…</option>}
              {f.choices.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                  {c.id === f.suggested?.id ? " (suggested)" : ""}
                </option>
              ))}
              <option value={NOBODY}>Nobody: take {f.name} out</option>
            </select>
          </label>
          <Button
            type="button"
            variant="primary"
            onClick={() => askSwap(f, instead, !!check)}
            disabled={busy !== null || !instead}
            data-testid="all-frames-fix-go"
          >
            {busy === "swap"
              ? "Changing…"
              : who
                ? `Put ${who.name} in ${these} instead · free`
                : instead === NOBODY
                  ? `Take ${f.name} out of ${these} · free`
                  : "Choose who it is first"}
          </Button>
          {check ? (
            <Button
              type="button"
              onClick={() => keepOk([...okParts.filter((k) => k !== check.key), check.key])}
              disabled={busy !== null}
              data-testid="all-frames-check-ok"
            >
              It&apos;s right, leave it
            </Button>
          ) : null}
        </div>
        {who || !check ? (
          <p className="max-w-[80ch] text-muted" data-testid="all-frames-fix-why">
            {who && who.id === f.suggested?.id ? `Suggested because ${f.suggested.why}. ` : ""}
            {who?.already
              ? `${who.name} is already in ${who.already} of ${theShots}: there ${f.name} simply leaves. `
              : ""}
            {who
              ? `${who.name} wears ${who.wears ? `“${who.wears}”` : "the outfit each scene calls for"} there.`
              : ""}
            {check ? null : (
              <>
                {who ? " " : ""}Nothing else in {theShots} changes. If {f.name} is not one of these people,
                give {f.name} an outfit on{" "}
                <Link href={`/projects/${slug}/looks`} className="underline">
                  Looks
                </Link>{" "}
                instead.
              </>
            )}
          </p>
        ) : null}
      </li>
    );
  };

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="all-frames">
      <RefreshWhileActive active={active} intervalMs={4000} />
      <p className="text-muted">
        Each shot gets one picture: the frame it is filmed from, drawn from its location, the people in it and
        what they wear.
      </p>
      <div className="space-y-1" data-testid="all-frames-progress">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className={cn("text-[13px] font-medium", madeCount === all.length && "text-pass")}>
            {madeCount === all.length ? "✓ " : ""}
            {madeCount} of {plural(all.length, "shot")} {madeCount === 1 ? "has" : "have"} a picture
          </span>
          <span className="text-muted">
            {[
              makingCount ? `${makingCount} being made` : "",
              waitingCount ? `${waitingCount} waiting their turn` : "",
            ]
              .filter(Boolean)
              .join(" · ") || (madeCount < all.length ? "nothing is being made right now" : "")}
          </span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-line">
          <div
            className="h-full bg-accent transition-all duration-500"
            style={{ width: `${Math.round((100 * madeCount) / all.length)}%` }}
          />
        </div>
      </div>

      <section className="space-y-1.5" data-testid="all-frames-details">
        <h3 className="font-medium">1. What each shot still needs</h3>
        {filled ? (
          <p className="text-pass" data-testid="all-frames-filled">
            {filled}
          </p>
        ) : null}
        {detailsLeft ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="primary"
                onClick={askDetails}
                disabled={busy !== null}
                data-testid="all-frames-fill"
              >
                {busy === "details"
                  ? `Filling in… ${progress ? `${progress.done} of ${plural(progress.total, "scene")} done` : ""}`
                  : toFill
                    ? `Fill in the details of ${plural(toFill, "shot")} · free`
                    : `Lock ${lockWords} · free`}
              </Button>
              {busy === "details" ? (
                <span className="text-muted" data-testid="all-frames-filling">
                  Keep this page open until it finishes.
                </span>
              ) : details.counts.outdoor ? (
                // beside the button: it is the one thing here the creator may want to say first
                <label className="flex flex-wrap items-center gap-2">
                  <span>Weather in the outdoor scenes</span>
                  <input
                    value={weather}
                    onChange={(e) => setWeather(e.target.value)}
                    maxLength={details.maxWeather}
                    className="!w-56"
                    data-testid="all-frames-weather"
                  />
                </label>
              ) : null}
            </div>
            {toFill ? (
              <p className="max-w-[80ch] text-muted">
                A picture needs a few things your shot plans don&apos;t say: which shot comes before, a camera
                that holds still, who is in frame, and the weather (indoor scenes are set to
                &quot;Indoors&quot;). Prism fills them in. Only empty fields are filled; nothing you wrote is
                changed.
              </p>
            ) : null}
            {toLock ? (
              <p className="max-w-[80ch] text-muted" data-testid="all-frames-locks">
                It also locks the {lockWords} these shots are drawn from, so every picture uses the same
                thing. A locked look or location can&apos;t be edited until you unlock it.
              </p>
            ) : null}
            {details.counts.outdated ? (
              <p className="max-w-[80ch] text-warn" data-testid="all-frames-outdated-note">
                {plural(details.counts.outdated, "picture")} you already chose{" "}
                {details.counts.outdated === 1 ? "was" : "were"} made before{" "}
                {details.counts.outdated === 1 ? "its" : "their"} look or location was locked, and will be
                marked out of date.
              </p>
            ) : null}
          </>
        ) : (
          <p className="text-pass" data-testid="all-frames-details-done">
            ✓ Every shot has the details a picture needs.
          </p>
        )}
        {fixed ? (
          <p
            className={fixed.ok ? "text-pass" : "text-fail"}
            role={fixed.ok ? "status" : "alert"}
            data-testid="all-frames-fixed"
          >
            {fixed.text}
          </p>
        ) : null}
        {reasons.size ? (
          <div className="space-y-0.5 text-warn" data-testid="all-frames-blocked">
            <p>
              {plural(blocked.length, "shot")} can&apos;t be drawn yet.
              {settleOnShot ? " Open a shot to fix it, then come back." : ""}
            </p>
            <ul className="space-y-0.5">
              {[...reasons.entries()].map(([why, shots]) => (
                <li key={why} data-testid="all-frames-reason">
                  {why}:{" "}
                  {shots.map((s, i) => (
                    <span key={s.id}>
                      {i ? ", " : ""}
                      <Link
                        href={s.href}
                        className="font-mono underline"
                        // (its own name: the Shots table below links each Shot by its bare code)
                        aria-label={`Open shot ${s.code}, ${s.title}`}
                      >
                        {s.code}
                      </Link>
                    </span>
                  ))}
                  {NO_OUTFIT.test(why) && outfitFixes.length === 0 ? (
                    <span className="text-muted">
                      {" "}
                      (give them one on{" "}
                      <Link href={`/projects/${slug}/looks`} className="underline">
                        Looks
                      </Link>
                      , or change who is in the shot)
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {reasons.size && outfitFixes.length ? (
          <ul className="space-y-2" data-testid="all-frames-fixes">
            {outfitFixes.map((f) => fixRow(f, null))}
          </ul>
        ) : null}
        {openChecks.length ? (
          <div className="space-y-2" data-testid="all-frames-checks">
            <p className="text-warn">
              Check who is in {openChecks.length === 1 ? "this scene" : "these scenes"} before making{" "}
              {openChecks.length === 1 ? "its" : "their"} pictures. The shots can be drawn as they are.
            </p>
            <ul className="space-y-2">{openChecks.map((c) => fixRow(c, c))}</ul>
          </div>
        ) : null}
        {castChecks.length > openChecks.length ? (
          <p className="text-[11.5px] text-muted" data-testid="all-frames-checks-hidden">
            {plural(castChecks.length - openChecks.length, "check")} you said{" "}
            {castChecks.length - openChecks.length === 1 ? "is" : "are"} right{" "}
            {castChecks.length - openChecks.length === 1 ? "is" : "are"} hidden.{" "}
            <button type="button" className="text-accent hover:underline" onClick={() => keepOk([])}>
              Show again
            </button>
          </p>
        ) : null}
        {asking && asking.kind !== "make" ? confirmBox : null}
      </section>

      <section className="space-y-2" data-testid="all-frames-pictures">
        <h3 className="font-medium">2. A picture of each shot</h3>
        {engines.length === 0 ? (
          <p className="text-muted" data-testid="all-frames-no-engine">
            No picture engine is switched on for this site.
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={engine}
              onChange={(e) => setEngine(e.target.value)}
              aria-label="Engine"
              className="!w-auto"
              // what waits was confirmed with its engine: stop it to choose another
              disabled={!!waiting || busy !== null}
              data-testid="all-frames-engine"
            >
              {engines.map((e) => (
                <option key={e.value} value={e.value}>
                  {e.label}
                  {e.value === suggested ? " (suggested)" : ""}
                  {e.test ? " (test pattern)" : ""}
                </option>
              ))}
            </select>
            <Button
              type="button"
              variant="primary"
              onClick={askMake}
              disabled={busy !== null || toMake.length === 0}
              data-testid="all-frames-make"
            >
              {busy === "make"
                ? "Starting…"
                : toMake.length
                  ? `Make ${plural(toMake.length, "picture")} · ${priceLabel}`
                  : "Nothing to make right now"}
            </Button>
            {waiting && waiting.items.length ? (
              <Button
                type="button"
                onClick={() => {
                  stops.current += 1;
                  setWaiting(null);
                  setMessage({
                    ok: true,
                    text: "Stopped: the pictures still waiting were not started and are not charged.",
                  });
                }}
                data-testid="all-frames-stop"
              >
                Stop the {waiting.items.length} still waiting
              </Button>
            ) : null}
          </div>
        )}
        {chosen?.paid && toMake.length && showsOwnerCost() ? (
          <p className="text-[11px] text-faint" data-testid="all-frames-owner-cost">
            Owner view: Prism&apos;s own cost for these is at most {usd(cost)} (price = cost ×{" "}
            {PRICE_MULTIPLIER}
            ).
          </p>
        ) : null}
        {placeless ? (
          <p className="max-w-[80ch] text-warn" data-testid="all-frames-no-place">
            {placelessWho} drawn without a picture of their place: {placelessWhy}. The place is then drawn
            from its description alone, so it can look different from shot to shot. Open a shot to see what
            its picture is drawn from.
          </p>
        ) : null}
        {unsureToMake ? (
          <p className="max-w-[80ch] text-warn" data-testid="all-frames-unsure">
            {unsureToMake === toMake.length
              ? unsureToMake === 1
                ? "This picture has"
                : `All ${unsureToMake} of these pictures have`
              : `${unsureToMake} of these ${toMake.length} pictures ${unsureToMake === 1 ? "has" : "have"}`}{" "}
            {unsureWho} in {unsureToMake === 1 ? "it" : "them"}, still to be checked in step 1. Settle that
            first, or {unsureToMake === 1 ? "it is" : "they are"} drawn as{" "}
            {unsureToMake === 1 ? "it is" : "they are"}.
          </p>
        ) : null}
        {toMake.length === 0 && !waiting && madeCount + makingCount < all.length ? (
          <p className="text-muted" data-testid="all-frames-why-none">
            {count("details")
              ? "Fill in the details above first."
              : count("ready")
                ? "Tick a scene below to make its pictures."
                : count("engine")
                  ? `${plural(count("engine"), "shot")} can't be made with this engine: ${
                      problems[engine]?.[all.find((s) => s.kind === "engine")!.id] ?? "choose another one"
                    }`
                  : "The shots left need settling first (see above)."}
          </p>
        ) : null}
        {waitingCount && !waiting?.paused ? (
          <p className="text-[11.5px] text-warn" data-testid="all-frames-keep-open">
            Keep this page open: the pictures waiting their turn start here as slots free up. If you leave,
            come back and press Make again; nothing already made is made twice.
          </p>
        ) : null}
        {pace === "paused" ? (
          <div
            className="max-w-[80ch] space-y-1 text-[11.5px] text-warn"
            role="status"
            data-testid="all-frames-slow"
            data-pace={pace}
          >
            <p>
              The engine turned away {PAUSE_AFTER} pictures in a row, each after several tries, so the page
              has stopped trying. Nothing was charged for them. That is usually not a busy minute but a limit
              on the engine account these pictures are made with (an allowance for the day, or a low usage
              tier), which only time or that account&apos;s own settings change.{" "}
              {plural(waitingCount, "picture")} still to make {waitingCount === 1 ? "is" : "are"} kept here,
              in order.
            </p>
            <Button
              type="button"
              onClick={() => {
                setWaiting((w) => (w ? resumeRun(w) : w));
                lastTry.current = 0;
                router.refresh();
              }}
              disabled={busy !== null}
              data-testid="all-frames-resume"
            >
              Try again now
            </Button>
          </div>
        ) : pace ? (
          <p
            className="max-w-[80ch] text-[11.5px] text-warn"
            role="status"
            data-testid="all-frames-slow"
            data-pace={pace}
          >
            {pace === "refusing"
              ? "The engine is turning pictures away for a moment (too many requests in a short time). Nothing is charged for a picture it turns away. The page waits and tries again by itself."
              : pace === "hold"
                ? "The engine turned a picture away, so the page waits a little before the next one (longer each time in a row). Nothing was charged for it, and it is made again by itself."
                : "Going one picture at a time from here, because the engine turned one away earlier."}
          </p>
        ) : null}
        {asking?.kind === "make" ? confirmBox : null}
        {/* what the press started is said until the engine changes the pace: from then the line above says where
            the run is, and the count at the top stays right */}
        {message && (!message.live || (active && !pace)) ? (
          <p
            className={message.ok ? "text-pass" : "text-fail"}
            role={message.ok ? "status" : "alert"}
            data-testid="all-frames-message"
          >
            {message.text}
          </p>
        ) : null}
        {failed.length ? (
          <ul className="space-y-0.5 text-fail" data-testid="all-frames-failed">
            {failed.slice(0, 5).map((s) => (
              // a picture the engine turned away is not a failure of the shot: it only has to be made again
              <li
                key={s.id}
                className={s.refused ? "text-warn" : undefined}
                data-refused={s.refused || undefined}
              >
                <Link
                  href={s.href}
                  className="font-mono underline"
                  aria-label={`Open shot ${s.code}, ${s.title}`}
                >
                  {s.code}
                </Link>{" "}
                {s.refused ? "was not made" : "failed"}: {s.failed}
              </li>
            ))}
            {failed.length > 5 ? (
              <li>and {failed.length - 5} more. Press Make to try them again.</li>
            ) : failed.some((s) => s.refused) ? (
              <li className="text-warn" data-testid="all-frames-refused-again">
                Press Make to make {failed.filter((s) => s.refused).length === 1 ? "it" : "them"} again.
              </li>
            ) : null}
          </ul>
        ) : null}

        {pickableScenes > 1 ? (
          <p className="flex flex-wrap gap-x-3 text-[11.5px]" data-testid="all-frames-pick-all">
            <span className="text-muted">Scenes to make:</span>
            <button
              type="button"
              className="text-accent hover:underline"
              onClick={() => setUnpicked(new Set())}
              data-testid="all-frames-tick-all"
            >
              tick all
            </button>
            <button
              type="button"
              className="text-accent hover:underline"
              onClick={() => setUnpicked(new Set(scenes.map((sc) => sc.id)))}
              data-testid="all-frames-tick-none"
            >
              untick all
            </button>
            <span className="text-muted">(untick all, then tick one, to try a single scene first)</span>
          </p>
        ) : null}
        <ul className="divide-y divide-line border border-line" data-testid="all-frames-scenes">
          {scenes.map((sc) => {
            const rows = all.filter((s) => s.scene.id === sc.id);
            const n = (k: Kind) => rows.filter((s) => s.kind === k).length;
            const pickable = rows.some((s) => s.kind === "ready");
            const summary = [
              `${n("done")} of ${plural(rows.length, "picture")}`,
              n("making") ? `${n("making")} being made` : "",
              n("waiting") ? `${n("waiting")} waiting` : "",
              n("details") ? `${n("details")} need details` : "",
              n("blocked") ? `${n("blocked")} can't be drawn yet` : "",
              n("choose") ? `${n("choose")} to choose on the shot` : "",
              n("engine") ? `${n("engine")} not with this engine` : "",
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <li
                key={sc.id}
                className="space-y-1.5 px-3 py-2"
                data-testid="all-frames-scene"
                data-scene={sc.number}
              >
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="w-4 shrink-0">
                    {pickable ? (
                      <input
                        type="checkbox"
                        checked={!unpicked.has(sc.id)}
                        onChange={() =>
                          setUnpicked((u) => {
                            const next = new Set(u);
                            if (next.has(sc.id)) next.delete(sc.id);
                            else next.add(sc.id);
                            return next;
                          })
                        }
                        className="!w-auto"
                        aria-label={`Make the pictures of scene ${sc.number}`}
                        data-testid="all-frames-pick"
                      />
                    ) : null}
                  </span>
                  <span className="font-mono text-muted">{sc.number}</span>
                  <span className="font-medium">{sc.heading}</span>
                  <span
                    className={n("done") === rows.length ? "text-pass" : "text-muted"}
                    data-testid="all-frames-scene-summary"
                  >
                    {n("done") === rows.length ? "✓ " : ""}
                    {summary}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5 pl-6">
                  {rows.map((s) => (
                    // a tile: the picture opens large where it is, and the name under it opens the shot
                    <div
                      key={s.id}
                      className="group w-28"
                      title={
                        [
                          `${s.code} ${s.title}`,
                          s.kind === "blocked" ? s.blockers.join("; ") : "",
                          s.kind === "engine" ? (problems[engine]?.[s.id] ?? "") : "",
                          s.outdated
                            ? "The shot changed after this picture was made: it is out of date."
                            : "",
                          s.unused ?? "",
                          s.failed && s.kind !== "done" && s.kind !== "making"
                            ? s.refused
                              ? `Not made: ${s.failed}`
                              : `The last try failed: ${s.failed}`
                            : "",
                        ]
                          .filter(Boolean)
                          .join("\n") || undefined
                      }
                      data-testid="all-frames-shot"
                      data-shot={s.code}
                      data-state={s.kind}
                      data-outdated={s.outdated || undefined}
                    >
                      {s.kind === "making" ? (
                        <MakingProgress
                          status={s.making?.status ?? "queued"}
                          startedAt={s.making?.startedAt ?? null}
                          createdAt={s.making?.createdAt ?? startedNow?.at ?? new Date(0).toISOString()}
                          engine={s.making?.engine ?? engine}
                          ratio="16:9"
                          retrying={s.making?.retrying ?? null}
                          noun="picture"
                          testId="all-frames-making"
                          compact
                          tiny
                        />
                      ) : s.picture?.url ? (
                        <ZoomImage
                          src={s.picture.url}
                          alt={`${s.code}: ${s.title}`}
                          loading="lazy"
                          testId="all-frames-picture"
                          wrapperClassName="block w-full"
                          className={cn(
                            "aspect-video w-full rounded-[3px] border object-cover",
                            s.outdated ? "border-warn" : "border-line group-hover:border-accent/60",
                          )}
                          caption={
                            <>
                              <span className="font-mono">{s.code}</span> {s.title}
                              {s.outdated ? (
                                <span className="text-warn">
                                  {" "}
                                  · out of date: the shot changed after this picture was made
                                </span>
                              ) : null}
                            </>
                          }
                        >
                          <Link
                            href={s.href}
                            className="rounded-[3px] border border-line2 px-2 py-1 text-[12px] text-fg hover:bg-panel2"
                            data-testid="all-frames-open-shot"
                          >
                            Open the shot
                          </Link>
                        </ZoomImage>
                      ) : (
                        <Link
                          href={s.href}
                          className={cn(
                            "flex aspect-video items-center justify-center rounded-[3px] border border-dashed px-1 text-center text-[10.5px]",
                            s.kind === "blocked" || (s.failed && s.kind !== "done")
                              ? "border-warn/60 text-warn"
                              : "border-line2 text-muted",
                          )}
                        >
                          {s.kind === "done"
                            ? "picture"
                            : s.failed && s.kind === "ready"
                              ? s.refused
                                ? "not made"
                                : "failed"
                              : s.kind === "waiting" && pace === "paused"
                                ? // the run has stopped trying: nothing here is waiting for a slot
                                  "kept for later"
                                : LABEL[s.kind as Exclude<Kind, "making" | "done">]}
                        </Link>
                      )}
                      <Link
                        href={s.href}
                        className="mt-0.5 block truncate text-[11px] hover:text-accent"
                        data-testid="all-frames-shot-link"
                      >
                        <span className="font-mono text-muted">{s.code}</span> {s.title}
                        {s.outdated ? <span className="text-warn"> · out of date</span> : null}
                      </Link>
                    </div>
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
        <p className="max-w-[80ch] text-[11.5px] text-muted">
          Click a picture to see it large; the name under it opens the shot. A finished picture becomes its
          shot&apos;s picture. To change one, open the shot, make another there and choose it. If you change a
          shot afterwards (camera, who is in it, what a line says), its picture is marked out of date: open
          the shot to make a new one. Choosing a voice for a line later does not mark it.
        </p>
      </section>
    </div>
  );
}
