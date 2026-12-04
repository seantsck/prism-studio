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
import { readsAsMinor } from "@/domain/voices";
import { showsOwnerCost, userPrice } from "@/domain/pricing/user-price";
import { confirmNow } from "@/lib/confirm-now";
import type { ActionResult } from "@/server/action-result";
import {
  cloneVoice,
  designVoice,
  keepVoice,
  recordLines,
  sameVoiceAs,
  type RecordLinesResult,
} from "@/server/episode-voice-actions";
import type { EpisodeVoiceLine, EpisodeVoiceSpeaker, EpisodeVoicesState } from "@/server/episode-voices";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const usd = (n: number) => `$${n.toFixed(2)}`;
const price = (cost: number) => usd(userPrice(cost) ?? 0);
const key = () =>
  typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : String(Math.random());

/**
 * VOICES FOR EVERY LINE (docs/voices.md): a voice for each speaker (three samples from a description, one kept), then
 * every line recorded in it for one confirmed price. Each recording becomes its line's chosen take.
 */
export function AllVoicesPanel({
  slug,
  episodeId,
  available,
  needsUpdate,
  speakers,
  lines,
}: { slug: string; episodeId: string } & EpisodeVoicesState) {
  const router = useRouter();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<null | { lines: EpisodeVoiceLine[]; again: boolean }>(null);

  // what waits its turn is kept on the server (docs/film-waiting-list.md): the page only shows it
  const waitingIds = new Set(lines.filter((l) => l.waiting).map((l) => l.id));
  const recorded = lines.filter((l) => l.take).length;
  // this run's lines, in one bar (docs/run-progress.md)
  const lineRun = useRun(`prism-voice-run:${episodeId}`);
  const lineRunCounts = lineRun.tally((id) => {
    const l = lines.find((x) => x.id === id);
    return l ? { working: l.making && !l.waiting, waiting: l.waiting, failed: !!l.failed } : null;
  });
  const making = lines.filter((l) => l.making && !l.waiting).length;
  const toRecord = lines.filter((l) => !l.take && !l.making && l.usd != null);
  const noVoice = lines.filter((l) => !l.take && l.usd == null);
  const cost = toRecord.reduce((s, l) => s + (l.usd ?? 0), 0);
  const speakerBusy = speakers.some((s) => s.working);
  const [sending, setSending] = useState(false);
  const active = making > 0 || waitingIds.size > 0 || speakerBusy || sending;

  // one request at the confirmed price: the server starts what fits and keeps the rest on its waiting list
  const start = async (list: EpisodeVoiceLine[], again: boolean) => {
    setAsking(null);
    setMessage(null);
    const items = list.filter((l) => l.usd != null).map((l) => ({ id: l.id, usd: l.usd! }));
    if (!items.length) return;
    lineRun.start(items.map((i) => i.id));
    setSending(true);
    try {
      const form = new FormData();
      form.set("projectSlug", slug);
      form.set("episodeId", episodeId);
      form.set("lineIds", items.map((i) => i.id).join(","));
      form.set("confirmedTotalUsd", items.reduce((s, i) => s + i.usd, 0).toFixed(4));
      if (again) form.set("again", "1");
      const r = (await recordLines(form)) as RecordLinesResult | ActionResult;
      if (!r.ok) setMessage({ ok: false, text: `Not started: ${r.error}` });
      else if ("started" in r) setMessage({ ok: !r.skipped.length, text: r.message });
    } catch {
      setMessage({
        ok: false,
        text: "The request did not finish. Some lines may be on their way: the page shows what was sent.",
      });
    } finally {
      setSending(false);
      router.refresh();
    }
  };

  // STOP: what waits its turn on the server is taken off the list (never started, never charged)
  const stop = async () => {
    try {
      const form = new FormData();
      form.set("projectSlug", slug);
      form.set("kind", "voices");
      form.set("ids", [...waitingIds].join(","));
      const r = await stopWaiting(form);
      setMessage(r.ok ? { ok: true, text: r.message ?? "Stopped." } : { ok: false, text: r.error });
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      router.refresh();
    }
  };

  const ask = (list: EpisodeVoiceLine[], again: boolean) => {
    const total = list.reduce((s, l) => s + (l.usd ?? 0), 0);
    const q = `Record ${plural(list.length, "line")} with ElevenLabs for ${price(total)}?`;
    const answer = confirmNow(q);
    if (answer === null) setAsking({ lines: list, again });
    else if (answer) start(list, again);
  };

  return (
    <div className="space-y-4 text-[12.5px]" data-testid="all-voices">
      <RefreshWhileActive active={active} intervalMs={2500} />
      <p className="max-w-[80ch] text-muted">
        Each speaker gets a voice made for them; then every line of the episode is recorded in it. A recording
        becomes its line&apos;s chosen take. Choosing a voice does not mark a shot&apos;s picture out of date.
      </p>
      {!available.ok ? (
        <p className="text-warn" data-testid="all-voices-unavailable">
          {available.reason}
        </p>
      ) : null}
      {needsUpdate ? (
        <p className="text-warn" data-testid="all-voices-needs-update">
          Voices need a one-time database update (migration 0072) that has not been applied yet.
        </p>
      ) : null}

      <section className="space-y-2">
        <h3 className="font-semibold">1. A voice for each speaker</h3>
        {speakers.length === 0 ? (
          <p className="text-muted">No shot of this episode has a line spoken by a character yet.</p>
        ) : (
          <ul className="divide-y divide-line border border-line" data-testid="all-voices-speakers">
            {speakers.map((s) => (
              <SpeakerRow
                key={s.key}
                slug={slug}
                episodeId={episodeId}
                speaker={s}
                disabled={!available.ok || busy}
                onBusy={setBusy}
                onMessage={setMessage}
              />
            ))}
          </ul>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="font-semibold">2. Every line, in its speaker&apos;s voice</h3>
        <p data-testid="all-voices-progress">
          {recorded === lines.length && lines.length ? "✓ " : ""}
          {recorded} of {plural(lines.length, "line")} recorded
          {making ? ` · ${making} being recorded` : ""}
          {waitingIds.size ? ` · ${waitingIds.size} waiting their turn` : ""}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            onClick={() => ask(toRecord, false)}
            disabled={!available.ok || busy || sending || toRecord.length === 0}
            data-testid="all-voices-record"
          >
            {sending
              ? "Sending…"
              : toRecord.length
                ? `Record ${plural(toRecord.length, "line")} · ${price(cost)}`
                : "Nothing to record right now"}
          </Button>
          {waitingIds.size ? (
            <Button type="button" variant="ghost" onClick={() => void stop()} data-testid="all-voices-stop">
              Stop the {waitingIds.size} still waiting
            </Button>
          ) : null}
        </div>
        {toRecord.length && showsOwnerCost() ? (
          <p className="text-[11px] text-faint" data-testid="all-voices-owner-cost">
            Owner view: Prism&apos;s cost about {usd(cost)} (ElevenLabs, per character).
          </p>
        ) : null}
        {noVoice.length ? (
          <p className="text-[11.5px] text-muted" data-testid="all-voices-no-voice">
            {plural(noVoice.length, "line")} wait{noVoice.length === 1 ? "s" : ""} for{" "}
            {noVoice.length === 1 ? "its" : "their"} speaker&apos;s voice: keep one above first.
            {noVoice.some((l) => !l.characterId)
              ? " A line with no character as its speaker cannot be recorded here."
              : ""}
          </p>
        ) : null}
        {waitingIds.size ? (
          <p className="text-[11.5px] text-muted" data-testid="all-voices-keep-open">
            You can close this page: the lines waiting their turn are kept by Prism and start on their own as
            slots free up.
          </p>
        ) : null}
        {making + waitingIds.size > 0 ? <NotifyControl /> : null}
        {asking ? (
          <div
            className="flex flex-wrap items-center gap-2 border border-line bg-panel2 p-2"
            data-testid="all-voices-confirm"
          >
            <span>
              Record {plural(asking.lines.length, "line")} with ElevenLabs for{" "}
              {price(asking.lines.reduce((s, l) => s + (l.usd ?? 0), 0))}?
            </span>
            <Button
              type="button"
              size="sm"
              onClick={() => start(asking.lines, asking.again)}
              data-testid="all-voices-yes"
            >
              Yes, record
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(null)}>
              Cancel
            </Button>
          </div>
        ) : null}
        {lineRunCounts ? (
          <RunProgress
            counts={lineRunCounts}
            doing="Recording"
            noun="line"
            onClear={lineRun.clear}
            serverHeld
            testId="lineRun-progress"
          />
        ) : null}
        {/* what a press started is said while it runs; a refusal stays until the next press */}
        {message && (!message.ok || active) ? (
          <p
            className={message.ok ? "text-pass" : "text-fail"}
            role={message.ok ? "status" : "alert"}
            data-testid="all-voices-message"
          >
            {message.text}
          </p>
        ) : null}
        <details className="border border-line" data-testid="all-voices-lines">
          <summary className="cursor-pointer px-2 py-1.5 text-muted">
            Listen to the lines ({lines.length})
          </summary>
          <ol className="divide-y divide-line">
            {lines.map((l) => (
              <li
                key={l.id}
                className="flex flex-wrap items-center gap-2 px-2 py-1.5"
                data-testid="all-voices-line"
                data-line={l.id}
              >
                <span className="w-12 shrink-0 font-mono text-[11px] text-muted">
                  {l.shotCode ?? l.sceneNumber}
                </span>
                <span className="w-28 shrink-0 truncate font-medium">{l.speaker}</span>
                <span className="min-w-0 flex-1">{l.text}</span>
                {l.take?.url ? (
                  <audio
                    src={l.take.url}
                    controls
                    preload="none"
                    className="h-7 w-56"
                    data-testid="all-voices-take"
                  />
                ) : null}
                <span className="text-[11px] text-muted" data-testid="all-voices-line-state">
                  {waitingIds.has(l.id)
                    ? "waiting"
                    : l.making
                      ? "recording…"
                      : l.failed && !l.take
                        ? "not recorded"
                        : !l.take && l.usd == null
                          ? "no voice yet"
                          : ""}
                </span>
                {l.take && l.usd != null && !l.making && !waitingIds.has(l.id) ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => ask([l], true)}
                    disabled={!available.ok || busy}
                    data-testid="all-voices-again"
                  >
                    Record again · {price(l.usd)}
                  </Button>
                ) : null}
                {l.failed && !l.take ? (
                  <span className="w-full text-[11px] text-fail">{l.failed}</span>
                ) : null}
              </li>
            ))}
          </ol>
        </details>
      </section>
    </div>
  );
}

function SpeakerRow({
  slug,
  episodeId,
  speaker: s,
  disabled,
  onBusy,
  onMessage,
}: {
  slug: string;
  episodeId: string;
  speaker: EpisodeVoiceSpeaker;
  disabled: boolean;
  onBusy: (b: boolean) => void;
  onMessage: (m: { ok: boolean; text: string } | null) => void;
}) {
  const router = useRouter();
  const [description, setDescription] = useState(s.description);
  const [editing, setEditing] = useState(!s.voice);
  const [own, setOwn] = useState(false);
  const [recording, setRecording] = useState<File | null>(null);
  const [consent, setConsent] = useState(false);
  const tooBig = !!recording && recording.size > 4 * 1024 * 1024;

  const run = async (action: (f: FormData) => Promise<ActionResult>, fields: Record<string, string>) => {
    onBusy(true);
    onMessage(null);
    try {
      const form = new FormData();
      form.set("projectSlug", slug);
      form.set("episodeId", episodeId);
      form.set("characterId", s.characterId);
      if (s.sceneId) form.set("sceneId", s.sceneId);
      form.set("idempotencyKey", key());
      for (const [k, v] of Object.entries(fields)) form.set(k, v);
      if (fields.consent && recording) form.set("recording", recording);
      const r = await action(form);
      onMessage(r.ok ? { ok: true, text: r.message ?? "Done." } : { ok: false, text: r.error });
      if (r.ok) {
        setEditing(false);
        setOwn(false);
        setRecording(null);
        setConsent(false);
      }
    } catch {
      onMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      onBusy(false);
      router.refresh();
    }
  };

  const design = () => {
    const q = `Make three sample voices for ${s.name} with ElevenLabs for ${price(s.designUsd ?? 0)}?`;
    if (confirmNow(q) === false) return;
    void run(designVoice, { description, confirmedTotalUsd: (s.designUsd ?? 0).toFixed(4) });
  };

  return (
    <li
      className="space-y-1.5 p-2"
      data-testid="all-voices-speaker"
      data-character={s.characterId}
      data-slot={s.key}
      data-voice={s.voice ? "kept" : "none"}
    >
      <div className="flex flex-wrap items-center gap-2">
        {s.pictureUrl ? (
          <ZoomImage
            src={s.pictureUrl}
            alt={`${s.name}: who this voice is for`}
            className="size-14 border border-line object-cover object-top"
            wrapperClassName="block shrink-0"
            caption={s.name}
            testId="all-voices-picture"
          />
        ) : (
          <Link
            href={s.characterHref}
            className="flex size-14 shrink-0 items-center justify-center border border-dashed border-line text-center text-[10px] leading-tight text-muted hover:text-ink"
            title={`${s.name} has no picture yet: open the character`}
            data-testid="all-voices-no-picture"
          >
            no picture
          </Link>
        )}
        <Link
          href={s.characterHref}
          className="font-semibold hover:underline"
          data-testid="all-voices-speaker-name"
        >
          {s.name}
        </Link>
        {s.sceneNumber ? <span className="text-[11px] text-muted">in scene {s.sceneNumber}</span> : null}
        <span className="text-[11px] text-muted">{plural(s.lineCount, "line")}</span>
        {s.voice ? (
          <span className="text-[11px] text-pass" data-testid="all-voices-kept">
            ✓ {s.voice.own ? "your own voice" : "has a voice"}
          </span>
        ) : null}
        {s.voice?.sampleUrl ? (
          <audio
            src={s.voice.sampleUrl}
            controls
            preload="none"
            className="h-7 w-56"
            data-testid="all-voices-kept-sample"
          />
        ) : null}
        {s.voice && !editing ? (
          <button
            type="button"
            className="text-[11.5px] text-accent hover:underline"
            onClick={() => setEditing(true)}
          >
            Design again
          </button>
        ) : null}
        {s.sameAs.length > 0 ? (
          <label className="flex items-center gap-1 text-[11.5px] text-muted">
            Same voice as
            <select
              className="text-[11.5px]"
              value=""
              disabled={disabled}
              data-testid="all-voices-same-as"
              onChange={(e) => {
                const from = e.target.value;
                if (from) void run(sameVoiceAs, { fromSceneId: from.slice(s.characterId.length + 1) });
              }}
            >
              <option value="">choose…</option>
              {s.sameAs.map((x) => (
                <option key={x.key} value={x.key}>
                  {x.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {!own ? (
          <button
            type="button"
            className="text-[11.5px] text-accent hover:underline"
            onClick={() => setOwn(true)}
            data-testid="all-voices-own-open"
          >
            Use my own voice
          </button>
        ) : null}
      </div>
      {editing ? (
        <div className="space-y-1">
          <label className="block text-[11px] text-muted" htmlFor={`voice-${s.key}`}>
            How {s.name} sounds (ElevenLabs designs the voice from this; age, gender, tone and accent help
            most)
          </label>
          <textarea
            id={`voice-${s.key}`}
            className="w-full max-w-3xl"
            rows={3}
            maxLength={1000}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            data-testid="all-voices-description"
          />
          {readsAsMinor(description) ? (
            <p className="text-[11.5px] text-warn" data-testid="all-voices-minor-hint">
              ElevenLabs may turn this down: it reads as a child&apos;s or a teenager&apos;s voice, which it
              does not make. Describe the adult voice that plays the part, as anime casting does (e.g.
              &ldquo;voiced by an adult actor in their early twenties: a young man&apos;s voice&rdquo;).
            </p>
          ) : null}
          {s.sampleText ? (
            <Button
              type="button"
              size="sm"
              onClick={design}
              disabled={disabled || !!s.working || !description.trim()}
              data-testid="all-voices-design"
            >
              Hear 3 sample voices · {price(s.designUsd ?? 0)}
            </Button>
          ) : (
            <p className="text-[11.5px] text-muted">
              {s.name} has too few words in this episode to hear a sample voice.
            </p>
          )}
        </div>
      ) : null}
      {own ? (
        <div className="space-y-1.5 border border-line bg-panel2 p-2" data-testid="all-voices-own">
          <p className="text-[11.5px] text-muted">
            A recording of the voice speaking, one to two minutes of clear speech with no music or other
            voices (a phone voice memo is fine; MP3 or M4A, up to 4 MB). ElevenLabs copies the voice from it,
            and every line of {s.name} is then spoken in it, in the line&apos;s own language. Included in the
            plan: no charge per character.
          </p>
          <input
            type="file"
            accept="audio/*"
            onChange={(e) => setRecording(e.target.files?.[0] ?? null)}
            data-testid="all-voices-own-file"
          />
          {tooBig ? <p className="text-[11.5px] text-fail">That file is larger than 4 MB.</p> : null}
          <label className="flex items-start gap-1.5 text-[11.5px]">
            <input
              type="checkbox"
              checked={consent}
              onChange={(e) => setConsent(e.target.checked)}
              data-testid="all-voices-own-consent"
            />
            <span>This is my voice, or I have the speaker&apos;s permission to copy it.</span>
          </label>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              onClick={() =>
                void run(cloneVoice, { consent: "1", description: `${s.name}'s voice, from a recording.` })
              }
              disabled={disabled || !!s.working || !recording || tooBig || !consent}
              data-testid="all-voices-own-make"
            >
              Make this {s.name}&apos;s voice
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setOwn(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {s.working ? (
        <p className="text-[11.5px] text-muted" data-testid="all-voices-working">
          {s.working === "keeping"
            ? "Saving this voice…"
            : s.working === "cloning"
              ? "Copying the voice from your recording…"
              : "Making three sample voices…"}
        </p>
      ) : null}
      {s.failed && !s.working ? (
        <p className="text-[11.5px] text-fail" data-testid="all-voices-failed">
          {s.failed}
        </p>
      ) : null}
      {s.samples.length && !s.working ? (
        <div className="space-y-1" data-testid="all-voices-samples">
          <p className="text-[11.5px] text-muted">
            Play the samples, then keep the one that sounds like {s.name}:
          </p>
          <div className="flex flex-wrap gap-3">
            {s.samples.map((x, i) => (
              <div key={x.assetId} className="flex items-center gap-1.5" data-testid="all-voices-sample">
                <span className="text-[11px] text-muted">{i + 1}</span>
                <audio src={x.url} controls preload="none" className="h-7 w-48" />
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => void run(keepVoice, { attemptId: x.attemptId, assetId: x.assetId })}
                  disabled={disabled}
                  data-testid="all-voices-keep"
                >
                  Use this voice
                </Button>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </li>
  );
}
