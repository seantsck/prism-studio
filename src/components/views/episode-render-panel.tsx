import { RENDER_COPY_PRESETS } from "@/render/copies";
import { ActionForm } from "@/components/action-form";
import { Badge, Button } from "@/components/ui";
import { requestEpisodeRender, retryEpisodeRender } from "@/server/episode-render-actions";
import type { EditTarget } from "./episode-edit-controls";
import type { RenderPanelVM, RenderRowVM } from "./episode-render-model";
import { RenderAutoRefresh } from "./episode-render-refresh";

/**
 * Phase 5B-V4 "Render Episode" on the Episode Edit page: what a render of the current SAVED revision will be, the one
 * explicit Render button, and every render of this Episode with its live state (Queued → Rendering → Assembling →
 * Verifying → Completed / Failed). A finished render plays here and downloads through the private asset route. A render
 * of an earlier revision stays available, labelled with its revision.
 */

const TONE: Record<string, "neutral" | "pass" | "warn" | "fail" | "info" | "accent"> = {
  queued: "neutral",
  rendering_segments: "info",
  assembling: "info",
  verifying: "info",
  completed: "pass",
  failed: "fail",
  cancelled: "neutral",
};

export function RenderPanel({
  target,
  projectSlug,
  vm,
}: {
  target: EditTarget;
  projectSlug: string;
  vm: RenderPanelVM;
}) {
  const job = vm.job;
  const busy = !!job && (job.state === "waiting" || job.state === "working");
  return (
    <section className="space-y-3 border border-line bg-panel p-3" data-testid="render-panel">
      <RenderAutoRefresh active={vm.anyActive} />
      <h2 className="text-[13px] font-semibold">The episode video</h2>
      <p className="max-w-[80ch] text-[12px] text-muted">
        Puts every clip, line, effect, background and piece of music of this edit together into one video (
        {vm.duration}) you can watch and download. Free, done on Prism&apos;s server. A full episode takes a
        while (tens of minutes); you can close the page while it works and come back.
      </p>

      {job && (busy || job.state === "failed") ? (
        <div className="max-w-[80ch] space-y-1.5" data-testid="render-job" data-state={job.state}>
          <div
            className="h-2 w-full overflow-hidden bg-panel2"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(job.fraction * 100)}
            aria-label="How far the episode video has got"
          >
            <div
              className={`h-full transition-[width] duration-700 ${job.state === "failed" ? "bg-fail" : "prism-gradient"}`}
              style={{
                width: `${Math.max(job.state === "waiting" ? 2 : 4, Math.round(job.fraction * 100))}%`,
              }}
            />
          </div>
          <p
            className={`text-[12px] ${job.state === "failed" ? "text-fail" : ""}`}
            data-testid="render-job-stage"
          >
            {job.stage}
            {job.timeLeft ? <span className="text-muted"> · {job.timeLeft}</span> : null}
          </p>
          {job.state === "working" || job.state === "waiting" ? (
            <p className="text-[11.5px] text-muted" data-testid="render-job-tell">
              You&apos;ll get an email (and a notification on any device you turned them on for) when
              it&apos;s ready.
            </p>
          ) : null}
          {job.stuck ? (
            <p className="text-[12px] text-warn" data-testid="render-job-stuck">
              The render worker hasn&apos;t picked it up yet. If this stays, the worker may be down: tell
              Claude.
            </p>
          ) : null}
          {job.state === "failed" ? (
            <ActionForm action={retryEpisodeRender} successMessage="" quiet>
              <input type="hidden" name="projectSlug" value={projectSlug} />
              <input type="hidden" name="renderId" value={job.id} />
              <Button type="submit" size="sm" data-testid="render-job-retry">
                Try again (the parts already made are kept)
              </Button>
            </ActionForm>
          ) : null}
        </div>
      ) : null}

      {!busy && !vm.currentDone ? (
        <ActionForm
          action={requestEpisodeRender}
          successMessage=""
          className="flex flex-wrap items-center gap-2"
        >
          <input type="hidden" name="projectSlug" value={target.projectSlug} />
          <input type="hidden" name="editId" value={target.editId} />
          <input type="hidden" name="expectedRevision" value={target.revision} />
          <input type="hidden" name="saveFirst" value="1" />
          <Button type="submit" variant="primary" disabled={!!vm.missingMessage} data-testid="render-episode">
            {vm.renders.some((r) => r.output)
              ? "Make the video again from this edit"
              : "Make the episode video"}
          </Button>
          {vm.missingMessage ? (
            <span className="text-[11.5px] text-warn" data-testid="render-blocked">
              {vm.missingMessage}
            </span>
          ) : null}
        </ActionForm>
      ) : null}

      {[...vm.renders].reverse().find((r) => r.output) ? (
        <LatestVideo r={[...vm.renders].reverse().find((r) => r.output)!} target={target} />
      ) : null}

      <details className="text-[11.5px]" data-testid="render-details">
        <summary className="cursor-pointer text-muted">Details and every video made</summary>
        <div className="mt-2 space-y-3">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5" data-testid="render-facts">
            <dt className="text-faint">Edit revision</dt>
            <dd data-testid="render-fact-revision">
              {vm.savedAs != null ? `Saved revision #${vm.savedAs}` : "Saved when you make the video"}{" "}
              (working revision {vm.editRevision})
            </dd>
            <dt className="text-faint">Duration</dt>
            <dd data-testid="render-fact-duration" data-ms={vm.durationMs}>
              {vm.duration}
            </dd>
            <dt className="text-faint">Segments</dt>
            <dd data-testid="render-fact-segments">
              {vm.visualSegments} visual items → {vm.renderSegments} render segments
            </dd>
            <dt className="text-faint">Missing media</dt>
            <dd data-testid="render-fact-missing" className={vm.missing.length ? "text-fail" : "text-pass"}>
              {vm.missing.length ? vm.missing.join(", ") : "None"}
            </dd>
            <dt className="text-faint">Target</dt>
            <dd data-testid="render-fact-target">{vm.target}</dd>
            <dt className="text-faint">Format</dt>
            <dd>{vm.format}</dd>
            <dt className="text-faint">Estimated cost</dt>
            <dd data-testid="render-fact-cost">{vm.cost}</dd>
          </dl>
          {vm.renders.length ? (
            <ol className="space-y-2" data-testid="render-list">
              {[...vm.renders].reverse().map((r) => (
                <RenderRow key={r.id} r={r} projectSlug={projectSlug} />
              ))}
            </ol>
          ) : null}
        </div>
      </details>
    </section>
  );
}

function LatestVideo({ r, target }: { r: RenderRowVM; target: EditTarget }) {
  const o = r.output!;
  return (
    <div className="space-y-2" data-testid="render-latest" data-asset-id={o.assetId}>
      <video controls preload="metadata" src={o.url} className="w-full max-w-[720px] rounded-lg bg-black">
        <track kind="captions" />
      </video>
      <div className="space-y-1.5" data-testid="render-downloads">
        <p className="text-[12px] text-muted">
          Download ({o.duration}
          {r.newerRevisionExists ? ", made from an earlier version of the edit" : ""}):
        </p>
        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <a
            href={o.downloadUrl}
            download={o.filename}
            className="inline-flex items-center gap-1.5 rounded-full border border-accent/60 px-3 py-1 text-fg hover:bg-accent/10"
            data-testid="render-latest-download"
          >
            Full quality{" "}
            <span className="text-muted">
              {o.resolution} · {o.size}
            </span>
          </a>
          {o.copies.map((c) => (
            <a
              key={c.id}
              href={c.downloadUrl}
              download
              className="inline-flex items-center gap-1.5 rounded-full border border-line px-3 py-1 text-fg hover:bg-fg/5"
              data-testid="render-copy-download"
              data-copy={c.id}
            >
              {c.label}{" "}
              <span className="text-muted">
                {c.resolution} · {c.size}
              </span>
            </a>
          ))}
        </div>
        {o.copies.length === 0 &&
        o.byteSize > RENDER_COPY_PRESETS[RENDER_COPY_PRESETS.length - 1]!.limitBytes ? (
          <ActionForm
            action={requestEpisodeRender}
            successMessage=""
            className="flex flex-wrap items-center gap-2"
          >
            <input type="hidden" name="projectSlug" value={target.projectSlug} />
            <input type="hidden" name="editId" value={target.editId} />
            <input type="hidden" name="expectedRevision" value={target.revision} />
            <input type="hidden" name="saveFirst" value="1" />
            <Button type="submit" size="sm" data-testid="render-make-copies">
              Make smaller download sizes
            </Button>
            <span className="text-[11.5px] text-muted">
              Under 500 MB, under 400 MB and a small preview. Free; the parts already made are reused.
            </span>
          </ActionForm>
        ) : null}
      </div>
    </div>
  );
}

function RenderRow({ r, projectSlug }: { r: RenderRowVM; projectSlug: string }) {
  return (
    <li
      className="space-y-1.5 border border-line2 p-2 text-[11.5px]"
      data-testid="episode-render"
      data-number={r.number}
      data-status={r.status}
      data-edit-revision={r.editRevision}
      data-saved-revision={r.savedRevisionNumber ?? ""}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono font-medium">Render #{r.number}</span>
        <span data-testid="render-status">
          <Badge tone={TONE[r.status] ?? "neutral"}>{r.statusLabel}</Badge>
        </span>
        {r.progress ? (
          <span className="text-muted" data-testid="render-progress">
            {r.progress}
          </span>
        ) : null}
        <span className="text-faint" data-testid="render-revision">
          Rendered from Edit revision #{r.savedRevisionNumber ?? r.editRevision}
        </span>
        {r.newerRevisionExists ? (
          <span data-testid="render-newer">
            <Badge tone="neutral">A newer Edit revision exists.</Badge>
          </span>
        ) : null}
      </div>
      {r.error ? (
        <div className="flex flex-wrap items-center gap-2 text-fail" data-testid="render-error">
          <span>{r.error}</span>
          <ActionForm action={retryEpisodeRender} successMessage="" quiet>
            <input type="hidden" name="projectSlug" value={projectSlug} />
            <input type="hidden" name="renderId" value={r.id} />
            <Button type="submit" size="sm" data-testid="render-retry">
              Retry
            </Button>
          </ActionForm>
        </div>
      ) : null}
      {r.output ? (
        <div className="space-y-1.5" data-testid="render-output" data-asset-id={r.output.assetId}>
          <video
            controls
            preload="metadata"
            src={r.output.url}
            className="w-full max-w-[720px] bg-black"
            data-testid="render-video"
            data-duration-ms={r.output.durationMs}
          >
            <track kind="captions" />
          </video>
          <div className="flex flex-wrap items-center gap-3">
            <span data-testid="render-output-duration">{r.output.duration}</span>
            <span data-testid="render-output-resolution">{r.output.resolution}</span>
            <span>{r.output.frameRate} fps</span>
            <span>{r.output.codecs}</span>
            <span data-testid="render-output-size">{r.output.size}</span>
            <a
              href={r.output.downloadUrl}
              download={r.output.filename}
              className="text-accent hover:underline"
              data-testid="render-download"
            >
              Download {r.output.filename}
            </a>
          </div>
          <details className="text-[11px]" data-testid="render-advanced">
            <summary className="cursor-pointer text-muted">Advanced</summary>
            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 font-mono text-[10.5px]">
              <dt className="text-faint">checksum</dt>
              <dd data-testid="render-checksum">{r.output.checksum}</dd>
              <dt className="text-faint">profile</dt>
              <dd>{r.output.profile}</dd>
              <dt className="text-faint">manifest</dt>
              <dd>{r.output.manifestFingerprint}</dd>
              <dt className="text-faint">segments</dt>
              <dd>{r.output.segments}</dd>
            </dl>
          </details>
        </div>
      ) : null}
    </li>
  );
}
