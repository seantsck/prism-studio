import { formatDuration } from "@/domain/duration";
import { editRateLabel } from "@/domain/edit/edit-rate";
import type { EpisodeEdit } from "@/domain/edit/model";
import { buildRenderManifest } from "@/domain/edit/render-manifest";
import type { ProjectData } from "@/domain/schemas";
import { buildRenderPlan, missingMedia, missingMediaMessage } from "@/render/plan";
import { canvasLabel, deliveryProfile } from "@/render/profile";
import {
  ACTIVE_RENDER_STATUSES,
  RENDER_STATUS_LABEL,
  type EpisodeRender,
  type RenderStatus,
} from "@/render/repository";

/**
 * Phase 5B-V4 display model of "Render Episode" on the Episode Edit page: what a render of the CURRENT saved revision
 * would be (before), and every render of this Episode (after), newest last. Pure; nothing here renders or writes.
 */

export interface RenderRowVM {
  id: string;
  number: number;
  status: RenderStatus;
  statusLabel: string;
  active: boolean;
  progress: string;
  editRevision: number;
  savedRevisionNumber: number | null;
  /** the Edit moved on since this render was requested: a historical finished render, not a broken one */
  newerRevisionExists: boolean;
  error: string | null;
  output: {
    assetId: string;
    url: string;
    downloadUrl: string;
    /** the smaller download copies (none on a video made before they existed) */
    copies: Array<{ id: string; label: string; size: string; resolution: string; downloadUrl: string }>;
    /** bytes of the full file (whether smaller copies would help) */
    byteSize: number;
    filename: string;
    duration: string;
    durationMs: number;
    resolution: string;
    frameRate: string;
    size: string;
    checksum: string;
    codecs: string;
    profile: string;
    manifestFingerprint: string;
    segments: string;
  } | null;
}

/**
 * The newest render, said plainly for the one progress bar on the page: what is happening now, how far along it is
 * and, once a part is done, about how long is left at its own pace (parts finished so far ÷ time since it started,
 * plus a minute to join them and add the sound).
 */
export interface RenderJobVM {
  id: string;
  number: number;
  state: "waiting" | "working" | "done" | "failed";
  /** what is happening, in plain words */
  stage: string;
  /** 0..1 */
  fraction: number;
  /** "about 12 min left", or a first word while it is too early to tell */
  timeLeft: string | null;
  /** it has waited for the render worker longer than it should (it never picked it up) */
  stuck: boolean;
}

export interface RenderPanelVM {
  editRevision: number;
  /** the saved revision the current state equals (null = unsaved changes: render refused until saved) */
  savedAs: number | null;
  duration: string;
  durationMs: number;
  visualSegments: number;
  renderSegments: number;
  missing: string[];
  missingMessage: string | null;
  target: string;
  format: string;
  cost: string;
  canRender: boolean;
  blockedReason: string | null;
  anyActive: boolean;
  renders: RenderRowVM[];
  /** the newest render, for the progress bar (null before the first) */
  job: RenderJobVM | null;
  /** a render of exactly the current state is already done or under way: the main button would only repeat it */
  currentDone: boolean;
}

const minutes = (ms: number) => {
  const m = Math.ceil(ms / 60_000);
  return m <= 1
    ? "about a minute left"
    : m < 60
      ? `about ${m} min left`
      : `about ${Math.floor(m / 60)} h ${m % 60} min left`;
};

/** How far the newest render has got, in words (see RenderJobVM). */
export function renderJobOf(r: EpisodeRender, nowMs: number): RenderJobVM {
  const base = { id: r.id, number: r.number, stuck: false, timeLeft: null as string | null };
  const total = Math.max(1, r.segmentsTotal);
  if (r.status === "completed")
    return { ...base, state: "done", stage: "Your episode video is ready.", fraction: 1 };
  if (r.status === "failed" || r.status === "cancelled")
    return {
      ...base,
      state: "failed",
      stage:
        r.status === "cancelled"
          ? "The video was cancelled."
          : (r.errorMessage ?? "The video could not be made."),
      fraction: r.segmentsDone / total,
    };
  if (r.status === "queued" && !r.startedAt) {
    const waited = nowMs - Date.parse(r.createdAt);
    return {
      ...base,
      state: "waiting",
      stage: "Waiting for the render worker to start it…",
      fraction: 0,
      stuck: waited > 5 * 60_000,
    };
  }
  const started = Date.parse(r.startedAt ?? r.createdAt);
  const pace = r.segmentsDone > 0 ? (nowMs - started) / r.segmentsDone : null;
  const parts = r.segmentsTotal;
  if (r.status === "assembling" || r.status === "verifying" || r.segmentsDone >= parts)
    return {
      ...base,
      state: "working",
      stage:
        r.status === "verifying"
          ? "Checking the finished video…"
          : "Joining the parts into one video and adding the sound…",
      fraction: r.status === "verifying" ? 0.97 : 0.92,
      timeLeft: "almost done",
    };
  return {
    ...base,
    state: "working",
    stage: `Making part ${Math.min(r.segmentsDone + 1, parts)} of ${parts}: putting its clips, lines, effects, background and music together…`,
    fraction: 0.9 * (r.segmentsDone / total),
    timeLeft:
      pace == null ? "working out how long it will take" : minutes(pace * (parts - r.segmentsDone) + 60_000),
  };
}

const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 2 : 1)} MB`;

export function renderPanelOf(
  data: ProjectData,
  edit: EpisodeEdit,
  savedAs: number | null,
  renders: readonly EpisodeRender[],
  nowMs: number = Date.now(),
): RenderPanelVM {
  const manifest = buildRenderManifest(data, edit);
  const profile = deliveryProfile(manifest.target);
  const missing = missingMedia(manifest);
  const plan = missing.length ? null : buildRenderPlan(manifest, profile);
  const rows = renders.map<RenderRowVM>((r) => {
    const active = (ACTIVE_RENDER_STATUSES as readonly string[]).includes(r.status);
    const o = r.output;
    return {
      id: r.id,
      number: r.number,
      status: r.status,
      statusLabel: RENDER_STATUS_LABEL[r.status],
      active,
      progress:
        r.status === "rendering_segments" || r.status === "queued"
          ? `${r.segmentsDone}/${r.segmentsTotal} segments`
          : r.status === "completed"
            ? `${r.segmentsTotal}/${r.segmentsTotal} segments`
            : "",
      editRevision: r.editRevision,
      savedRevisionNumber: r.savedRevisionNumber,
      newerRevisionExists: edit.revision > r.editRevision,
      error: r.status === "failed" ? (r.errorMessage ?? "The render failed.") : null,
      output: o
        ? {
            assetId: o.assetId,
            url: `/api/assets/${o.assetId}`,
            downloadUrl: `/api/assets/${o.assetId}?download=1`,
            copies: (o.copies ?? []).map((c) => ({
              id: c.id,
              label: c.label,
              size: mb(c.byteSize),
              resolution: `${c.height}p`,
              downloadUrl: `/api/assets/${c.assetId}?download=1`,
            })),
            byteSize: o.byteSize,
            filename: o.filename,
            duration: formatDuration(o.durationMs),
            durationMs: o.durationMs,
            resolution: `${o.width}×${o.height}`,
            frameRate: o.frameRate,
            size: mb(o.byteSize),
            checksum: o.checksum,
            codecs: [o.videoCodec.toUpperCase(), o.audioCodec?.toUpperCase()].filter(Boolean).join(" + "),
            profile: r.profile.id,
            manifestFingerprint: r.manifestFingerprint,
            segments: `${o.segmentsRendered} rendered, ${o.segmentsReused} reused`,
          }
        : null,
    };
  });
  const anyActive = rows.some((r) => r.active);
  const blockedReason = missing.length
    ? missingMediaMessage(missing)
    : savedAs == null
      ? "Save this Edit revision before rendering it."
      : null;
  return {
    editRevision: edit.revision,
    savedAs,
    duration: formatDuration(manifest.totalMs),
    durationMs: manifest.totalMs,
    visualSegments: manifest.segments.filter((s) => s.kind === "shot").length,
    renderSegments: plan?.pieces.length ?? 0,
    missing: missing.map((m) => m.shotCode ?? m.itemId.slice(0, 8)),
    missingMessage: missing.length ? missingMediaMessage(missing) : null,
    target: `${canvasLabel(profile)} · ${editRateLabel(profile.fps)} · ${manifest.target.aspectRatio ?? "16:9"}`,
    format: "MP4 · H.264 yuv420p · AAC 48 kHz stereo (when the Episode has sound)",
    cost: "$0.00 — rendered by Prism's render worker; no provider call",
    canRender: blockedReason == null,
    blockedReason,
    anyActive,
    renders: rows,
    job: renders.length ? renderJobOf(renders[renders.length - 1]!, nowMs) : null,
    currentDone: renders.some(
      (r) => r.editRevision === edit.revision && r.status !== "failed" && r.status !== "cancelled",
    ),
  };
}
