"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui";
import { userPrice } from "@/domain/pricing/user-price";
import { cn } from "@/lib/utils";
import { clearStoryLengths, setShotLength, applyStoryLengths } from "@/server/story-length-actions";
import type { StoryLengthsState } from "@/server/story-lengths";

const mmss = (ms: number) => {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const secs = (ms: number) => `${(ms / 1000).toFixed(ms % 1000 ? 1 : 0)} s`;
const usd = (n: number | null) => (n === null ? "—" : `$${(userPrice(n) ?? 0).toFixed(2)}`);

/**
 * SHOT LENGTHS FROM THE STORY (docs/story-lengths.md): each shot's length now beside the length its story asks for,
 * the running time and the filming price both ways. "Use the story's lengths" sets every shot not filmed yet; one shot
 * can be set by hand. Free: nothing is made here.
 */
export function StoryLengthsPanel({
  slug,
  episodeId,
  engine,
  choices,
  scenes,
  runtimeNowMs,
  runtimeStoryMs,
  toFilm,
  changes,
}: { slug: string; episodeId: string } & StoryLengthsState) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [open, setOpen] = useState(false);
  const all = scenes.flatMap((s) => s.shots);
  const tooMuch = all.filter((s) => s.tooMuch && !s.filmed);
  const cuts = all.filter((s) => s.cutsLines && !s.filmed);

  const run = async (
    key: string,
    action: (f: FormData) => Promise<{ ok: boolean; message?: string; error?: string }>,
    extra: Record<string, string> = {},
  ) => {
    setBusy(key);
    setMessage(null);
    try {
      const form = new FormData();
      form.set("projectSlug", slug);
      form.set("episodeId", episodeId);
      for (const [k, v] of Object.entries(extra)) form.set(k, v);
      const r = await action(form);
      setMessage(
        r.ok ? { ok: true, text: r.message ?? "Saved." } : { ok: false, text: r.error ?? "Not saved." },
      );
      if (r.ok) router.refresh();
    } catch {
      setMessage({ ok: false, text: "The request did not go through. Try again." });
    } finally {
      setBusy(null);
    }
  };

  if (!engine)
    return (
      <p className="text-[12.5px] text-muted" data-testid="story-lengths-none">
        No video engine is available on this server, so shot lengths cannot be worked out.
      </p>
    );

  return (
    <div className="space-y-3 text-[12.5px]" data-testid="story-lengths">
      <p className="max-w-[80ch] text-muted">
        Each shot as long as its story needs: a wide view that sets a place holds longer than a quick
        close-up, a shot where several things happen gets time for each, and a shot with lines keeps them with
        a breath around them. Worked out from each shot&apos;s plan, free. Nothing changes until you use them,
        and a filmed shot is never changed.
      </p>
      <div
        className="grid max-w-[80ch] grid-cols-[auto_auto_auto] gap-x-6 gap-y-1"
        data-testid="story-lengths-summary"
      >
        <span />
        <span className="text-muted">Now</span>
        <span className="text-muted">Story lengths</span>
        <span>Episode running time</span>
        <span data-testid="story-runtime-now">{mmss(runtimeNowMs)}</span>
        <span className="font-medium" data-testid="story-runtime">
          {mmss(runtimeStoryMs)}
        </span>
        <span>
          {toFilm.count} shot{toFilm.count === 1 ? "" : "s"} to film ({engine.label})
        </span>
        <span>
          {mmss(toFilm.nowMs)} · {usd(toFilm.nowUsd)}
        </span>
        <span className="font-medium" data-testid="story-to-film">
          {mmss(toFilm.storyMs)} · {usd(toFilm.storyUsd)}
        </span>
      </div>
      {tooMuch.length ? (
        <p className="max-w-[80ch] text-warn" data-testid="story-too-much">
          The story asks for more than one clip can hold in {tooMuch.map((s) => s.code).join(", ")}: they are
          set to the longest clip. Splitting each into two shots keeps all of it.
        </p>
      ) : null}
      {cuts.length ? (
        <p className="max-w-[80ch] text-warn" data-testid="story-cuts-lines">
          {cuts.map((s) => s.code).join(", ")}: set shorter than their lines. Use the story&apos;s lengths, or
          set them back to automatic.
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          onClick={() => void run("use", applyStoryLengths)}
          disabled={!!busy || changes === 0}
          data-testid="story-lengths-use"
        >
          {busy === "use"
            ? "Setting…"
            : changes
              ? `Use the story's lengths for ${changes} shot${changes === 1 ? "" : "s"}`
              : "Every shot has the story's length"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => void run("clear", clearStoryLengths)}
          disabled={!!busy || !all.some((s) => !s.filmed && s.setMs !== null)}
          data-testid="story-lengths-clear"
        >
          Back to automatic
        </Button>
        <button
          type="button"
          className="text-[11.5px] text-accent hover:underline"
          onClick={() => setOpen((o) => !o)}
          data-testid="story-lengths-toggle"
        >
          {open ? "Hide each shot" : "See each shot"}
        </button>
      </div>
      {message ? (
        <p
          className={message.ok ? "text-pass" : "text-fail"}
          role={message.ok ? "status" : "alert"}
          data-testid="story-lengths-message"
        >
          {message.text}
        </p>
      ) : null}
      {open ? (
        <div className="space-y-3">
          {scenes.map((scene) => (
            <section key={scene.id}>
              <h4 className="mb-1 text-[11.5px] text-muted">
                <span className="mr-1.5 font-mono">{scene.number}</span>
                {scene.heading}
              </h4>
              <div className="divide-y divide-line border border-line">
                {scene.shots.map((s) => (
                  <div
                    key={s.id}
                    className="grid grid-cols-[3.5rem_1fr_auto] items-center gap-2 px-2 py-1"
                    data-testid="story-length-shot"
                    data-shot={s.code}
                  >
                    <span className="font-mono text-muted">{s.code}</span>
                    <span className="min-w-0">
                      <span className="line-clamp-1">{s.beat || "—"}</span>
                      <span className={cn("text-[11px]", s.tooMuch ? "text-warn" : "text-faint")}>
                        story: {secs(s.storyMs)} ({s.why}
                        {s.tooMuch ? "; more than one clip holds" : ""})
                      </span>
                    </span>
                    {s.filmed ? (
                      <span className="text-[11.5px] text-muted" data-testid="story-length-filmed">
                        filmed · {secs(s.nowMs)}
                      </span>
                    ) : (
                      <select
                        className="!w-auto"
                        value={s.setMs === null ? "auto" : String(s.nowMs)}
                        disabled={!!busy}
                        onChange={(e) => void run(s.id, setShotLength, { shotId: s.id, ms: e.target.value })}
                        aria-label={`Length of ${s.code}`}
                        data-testid="story-length-choice"
                      >
                        <option value="auto">automatic ({secs(s.autoMs)})</option>
                        {choices.map((ms) => (
                          <option key={ms} value={String(ms)}>
                            {secs(ms)}
                            {ms === s.storyMs ? " · story" : ""}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      ) : null}
    </div>
  );
}
