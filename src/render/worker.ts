import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { RENDER_COPY_PRESETS, planCopy, smaller, type RenderCopy, type RenderCopyPreset } from "./copies";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { derivedAssetId } from "@/media/delivery";
import { MediaError } from "@/media/types";
import type { Asset } from "@/domain/schemas";
import { safeFileName } from "@/lib/storage-paths";
import { FfmpegEpisodeRenderer, sniffRenderInput, type LocalSource } from "./ffmpeg-renderer";
import { resolveTitleFonts, titleFontIdentity, TitleFontError, type ResolvedFont } from "./fonts";
import { buildRenderPlan, pictureSourcesOf, RenderPlanError, type RenderPiece } from "./plan";
import {
  RENDER_LEASE_MS,
  RenderError,
  type ClaimedRender,
  type EpisodeRender,
  type RenderOutput,
  type RenderStorage,
  type RenderWorkerStore,
} from "./repository";

/**
 * Phase 5B-V4 render worker: runs ONE claimed render at a time, ONE ffmpeg process at a time (segment concurrency 1:
 * correctness over speed). For a claimed render:
 *
 *   1. plan      the FROZEN manifest + profile → pieces (never the Edit tables; a later edit cannot reach this)
 *   2. sources   each source Asset of the render's own project, read from private storage into the job's temp dir
 *                when the first uncached piece needs it (and removed after its last piece), verified against the
 *                checksum the manifest froze (a changed source fails the render: nothing mixed)
 *   3. segments  per piece: a cached segment is REUSED when its record exists and both objects re-hash to the recorded
 *                checksums; otherwise rendered, stored under its deterministic key and recorded. Progress is durable
 *   4. assemble  the normalized pieces, in order, sequentially (concat)
 *   5. verify    ffprobe: H.264, the canvas, the rate, the exact frame count (= the manifest's timeline), AAC when sound
 *   6. complete  the MP4 becomes a NEW immutable private Asset (deterministic id per render: a retry never duplicates it)
 *
 * Any failure → `failed` with a short, path-free message; cached segments stay for the retry; no output Asset exists.
 * The job's temp directory is removed in `finally`, success or failure. The worker reads no provider credential.
 */

export interface RenderWorkerDeps {
  store: RenderWorkerStore;
  /** private object storage holding the sources, the segment cache and the output */
  storage: RenderStorage;
  /** how the output Asset row names that storage (local disk in memory mode, the private bucket in Supabase mode) */
  storageProvider: Asset["storageProvider"];
  bucket: string | null;
  renderer?: FfmpegEpisodeRenderer;
  workerId: string;
  now?: () => Date;
  tempRoot?: string;
  /** where the fonts are looked up (tests / hosted override); default = fontSearchDirs() */
  fontDirs?: string[];
  /** test seam: called before each piece is RENDERED (not reused); throw to simulate a crash mid-render */
  beforeRenderPiece?: (piece: RenderPiece, renderId: string) => void | Promise<void>;
  /** test seam: called after the plan is built (to change the Edit while this render runs) */
  afterPlan?: (renderId: string) => void | Promise<void>;
  logger?: (line: string) => void;
  /**
   * How many pieces are made at once (default 1: one after another). A render machine with several CPUs makes several
   * pieces in parallel; the output is the same (each piece is its own ffmpeg run, joined in order).
   */
  pieceConcurrency?: number;
  /** the download sizes made after each render (default RENDER_COPY_PRESETS; tests pass small limits) */
  copyPresets?: readonly RenderCopyPreset[];
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const sha256File = (file: string) =>
  new Promise<string>((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file)
      .on("data", (c) => h.update(c))
      .on("error", reject)
      .on("end", () => resolve(h.digest("hex")));
  });

/** Where a project's cached segments live in private storage: inside the project's own prefix (Storage RLS). */
export const segmentObjectPath = (projectId: string, cacheKey: string, ext: "mp4" | "wav") =>
  `${projectId}/${derivedAssetId(`render-segment|${projectId}|${cacheKey}`)}/segment-${cacheKey.slice(0, 32)}.${ext}`;

export const renderOutputAssetId = (renderId: string) => derivedAssetId(`episode-render|${renderId}`);

export interface RenderRunResult {
  renderId: string;
  status: "completed" | "failed";
  rendered: number;
  reused: number;
  error?: string;
}

export class EpisodeRenderWorker {
  private readonly renderer: FfmpegEpisodeRenderer;
  private readonly now: () => Date;

  constructor(private readonly deps: RenderWorkerDeps) {
    this.renderer = deps.renderer ?? new FfmpegEpisodeRenderer();
    this.now = deps.now ?? (() => new Date());
  }

  private iso() {
    return this.now().toISOString();
  }

  /** Claims and runs the next render; null when nothing is queued. */
  async runOnce(): Promise<RenderRunResult | null> {
    const claimed = await this.deps.store.claimNext(this.deps.workerId, this.iso(), RENDER_LEASE_MS);
    if (!claimed) return null;
    return this.runClaimed(claimed);
  }

  /** Runs until nothing is queued (the inline / test loop). */
  async drain(): Promise<RenderRunResult[]> {
    const out: RenderRunResult[] = [];
    for (let r = await this.runOnce(); r; r = await this.runOnce()) out.push(r);
    return out;
  }

  private async runClaimed({ render, leaseToken }: ClaimedRender): Promise<RenderRunResult> {
    const { store } = this.deps;
    const dir = await mkdtemp(path.join(this.deps.tempRoot ?? tmpdir(), "prism-render-"));
    let rendered = 0;
    let reused = 0;
    try {
      const profile = render.profile;
      const hasTitles = render.manifest.segments.some((s) => s.kind === "title");
      const fonts: { film: ResolvedFont; plain: ResolvedFont } | null = hasTitles
        ? await resolveTitleFonts(this.deps.fontDirs)
        : null;
      const plan = buildRenderPlan(render.manifest, profile, fonts ? titleFontIdentity(fonts) : null);
      await this.deps.afterPlan?.(render.id);

      // sources: every Asset the plan reads, verified against the frozen manifest checksums. Fetched only when a piece
      // that is NOT already cached needs it, and removed from the temp dir after the last piece that uses it, so the
      // disk (and memory) a render needs no longer grows with the episode: a re-run whose pieces are all cached
      // downloads no source at all.
      const local = new Map<string, LocalSource>();
      const frozen = new Map<string, string | null>();
      // how many pieces still need each source: a source is removed when the last of them has finished
      const pending = new Map<string, number>();
      const usesOf = (piece: RenderPiece) => [
        ...new Set([
          ...pictureSourcesOf(piece).map((pic) => pic.assetId),
          ...piece.audio.map((a) => a.assetId),
        ]),
      ];
      for (const piece of plan.pieces) {
        for (const pic of pictureSourcesOf(piece)) frozen.set(pic.assetId, pic.checksum);
        for (const a of piece.audio) if (!frozen.has(a.assetId)) frozen.set(a.assetId, a.checksum);
        for (const id of usesOf(piece)) pending.set(id, (pending.get(id) ?? 0) + 1);
      }
      const fetching = new Map<string, Promise<void>>();
      const fetchSource = (assetId: string) => {
        let f = fetching.get(assetId);
        if (!f) {
          f = this.fetchSource(render.projectId, assetId, frozen.get(assetId) ?? null, dir, local);
          fetching.set(assetId, f);
        }
        return f;
      };
      const pieceDone = async (piece: RenderPiece) => {
        for (const id of usesOf(piece)) {
          const left = (pending.get(id) ?? 1) - 1;
          pending.set(id, left);
          if (left > 0) continue;
          await fetching.get(id)?.catch(() => undefined);
          const src = local.get(id);
          if (src) {
            await rm(path.join(dir, src.file), { force: true });
            local.delete(id);
          }
        }
      };

      // segments: up to `pieceConcurrency` at once (1 = one after another). Progress is the number of pieces FINISHED,
      // written in order so it never goes backwards; the first error stops new pieces and fails the render.
      const outs: Array<{ video: string; audio: string | null }> = new Array(plan.pieces.length);
      const concurrency = Math.max(1, Math.floor(this.deps.pieceConcurrency ?? 1));
      let next = 0;
      let finished = 0;
      let failure: unknown = null;
      let progress: Promise<unknown> = Promise.resolve();
      const runPiece = async (piece: RenderPiece) => {
        const name = `p${String(piece.index).padStart(4, "0")}`;
        // the picture and the sound are cached apart: a change to the sound (the mix, an effect, the music) renders
        // only the sound again, and the picture is reused (docs/render-mix.md)
        const video = await this.reuseFile(render.projectId, piece.cacheKey, "mp4", dir, `${name}.mp4`);
        const audio = plan.hasAudio
          ? await this.reuseFile(render.projectId, piece.soundKey, "wav", dir, `${name}.wav`)
          : null;
        if (video && (audio || !plan.hasAudio)) {
          reused++;
          outs[piece.index] = { video, audio };
        } else {
          await this.deps.beforeRenderPiece?.(piece, render.id);
          const needs = [
            ...(video ? [] : pictureSourcesOf(piece).map((p) => p.assetId)),
            ...(plan.hasAudio && !audio ? piece.audio.map((a) => a.assetId) : []),
          ];
          for (const id of new Set(needs)) await fetchSource(id);
          const v =
            video ??
            (await this.keep(
              render.projectId,
              piece.cacheKey,
              "mp4",
              dir,
              await this.renderer.renderPicture(piece, profile, dir, name, local, fonts),
              piece,
            ));
          const a = !plan.hasAudio
            ? null
            : (audio ??
              (await this.keep(
                render.projectId,
                piece.soundKey,
                "wav",
                dir,
                await this.renderer.renderSound(piece, dir, name, local),
                piece,
              )));
          rendered++;
          outs[piece.index] = { video: v, audio: a };
        }
        await pieceDone(piece);
        const done = ++finished;
        progress = progress.then(() =>
          store.progress(render.id, leaseToken, { segmentsDone: done }, this.iso()),
        );
        await progress;
      };
      const lane = async () => {
        while (failure == null && next < plan.pieces.length) {
          const piece = plan.pieces[next++]!;
          try {
            await runPiece(piece);
          } catch (err) {
            failure ??= err;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, plan.pieces.length) }, lane));
      if (failure != null) throw failure;

      // assemble + verify
      await store.progress(render.id, leaseToken, { status: "assembling" }, this.iso());
      const filename = safeFileName(render.outputFilename || `episode-render-${render.number}.mp4`);
      const final = await this.renderer.assemble(dir, outs, profile, plan.hasAudio, "final.mp4");
      // the pieces are in the final file (and in the cache): free their space before it is checked and uploaded
      for (const o of outs) {
        await rm(path.join(dir, o.video), { force: true });
        if (o.audio) await rm(path.join(dir, o.audio), { force: true });
      }
      await store.progress(render.id, leaseToken, { status: "verifying" }, this.iso());
      const probe = await this.renderer.probe(dir, final);
      const fps = `${profile.fps.num}/${profile.fps.den}`;
      const problems = [
        probe.videoCodec !== "h264" && `video codec ${probe.videoCodec}`,
        (probe.width !== profile.canvas.width || probe.height !== profile.canvas.height) &&
          `size ${probe.width}×${probe.height}`,
        probe.frameRate !== fps && `frame rate ${probe.frameRate}`,
        probe.frames !== plan.totalFrames && `${probe.frames} frames instead of ${plan.totalFrames}`,
        plan.hasAudio && probe.audioCodec !== "aac" && `audio ${probe.audioCodec ?? "missing"}`,
      ].filter(Boolean);
      if (problems.length)
        throw new RenderRunError(
          "verification_failed",
          `The final file did not verify: ${problems.join(", ")}.`,
        );
      // the finished episode can be a gigabyte: hashed and uploaded as a stream, never held in memory whole
      const finalPath = path.join(dir, final);
      const byteSize = (await stat(finalPath)).size;
      const checksum = await sha256File(finalPath);
      const assetId = renderOutputAssetId(render.id);
      const objectPath = `${render.projectId}/${assetId}/${filename}`;
      await this.writeFile(objectPath, finalPath, "video/mp4");
      const durationMs = Math.round((plan.totalFrames * 1000 * profile.fps.den) / profile.fps.num);
      const now = this.iso();
      const asset: Asset = {
        id: assetId,
        projectId: render.projectId,
        createdBy: render.createdBy,
        type: "video",
        purpose: "episode_render",
        source: "derived",
        name: filename,
        originalFilename: filename,
        storageProvider: this.deps.storageProvider,
        bucket: this.deps.bucket,
        objectPath,
        mime: "video/mp4",
        byteSize,
        checksum,
        width: profile.canvas.width,
        height: profile.canvas.height,
        durationMs,
        frameRate: profile.fps.num / profile.fps.den,
        sampleRate: plan.hasAudio ? profile.audio.sampleRate : null,
        channels: plan.hasAudio ? profile.audio.channels : null,
        tags: ["episode-render"],
        notes: "",
        metadata: {
          renderId: render.id,
          renderNumber: render.number,
          editId: render.editId,
          editRevision: render.editRevision,
          manifestFingerprint: render.manifestFingerprint,
          stateFingerprint: render.stateFingerprint,
          profile: profile.id,
        },
        createdAt: now,
        updatedAt: now,
      };
      const output: RenderOutput = {
        assetId,
        filename,
        checksum,
        byteSize,
        durationMs,
        frames: probe.frames!,
        width: probe.width!,
        height: probe.height!,
        frameRate: probe.frameRate!,
        videoCodec: probe.videoCodec!,
        audioCodec: probe.audioCodec,
        segmentsReused: reused,
        segmentsRendered: rendered,
        toolVersion: await this.renderer.toolVersion(dir),
        fonts: fonts
          ? [fonts.film, fonts.plain].map((f) => ({ style: f.style, family: f.family, checksum: f.checksum }))
          : [],
      };
      // download sizes: smaller copies made from the finished file, each checked against its limit
      const copies = await this.makeCopies(render, leaseToken, dir, final, filename, asset, plan.hasAudio);
      if (copies.length) output.copies = copies.map((c) => c.copy);
      await store.complete(
        render.id,
        leaseToken,
        asset,
        output,
        now,
        copies.map((c) => c.asset),
      );
      this.deps.logger?.(`render ${render.id} completed (${rendered} rendered, ${reused} reused)`);
      return { renderId: render.id, status: "completed", rendered, reused };
    } catch (err) {
      const { code, message } = describe(err);
      this.deps.logger?.(`render ${render.id} failed: ${code}`);
      await store.fail(render.id, leaseToken, { code, message }, this.iso()).catch((e: unknown) => {
        if (!(e instanceof RenderError)) throw e; // a lost lease: another worker owns it now
      });
      return { renderId: render.id, status: "failed", rendered, reused, error: message };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** A cached segment, verified byte-for-byte against its record; a bad entry is dropped (and re-rendered). */
  /**
   * Writes an object at a DETERMINISTIC path (a segment's cache key, a render's own output). Hosted Storage refuses to
   * overwrite (`upsert: false`), so an object left by an interrupted attempt — uploaded, then the worker died before
   * the database recorded it — or a corrupted cached segment would otherwise fail every retry with "already exists".
   * The path is owned by this key / this render alone, and its record is written only after this succeeds, so
   * replacing the leftover is safe; a second failure is a real Storage error and fails the render.
   */
  private async write(objectPath: string, bytes: Uint8Array, contentType: string): Promise<void> {
    const { storage } = this.deps;
    try {
      await storage.put(objectPath, bytes, contentType);
    } catch {
      await storage.remove(objectPath);
      await storage.put(objectPath, bytes, contentType);
    }
  }

  /** One source of the render, read from private storage into the temp dir and verified (see runClaimed). */
  private async fetchSource(
    projectId: string,
    assetId: string,
    checksum: string | null,
    dir: string,
    local: Map<string, LocalSource>,
  ): Promise<void> {
    const { store, storage } = this.deps;
    const ref = await store.source(projectId, assetId);
    if (!ref?.objectPath)
      throw new RenderRunError(
        "source_missing",
        `A source of this render no longer exists (Asset ${assetId}).`,
      );
    const bytes = await storage.get(ref.objectPath);
    if (!bytes)
      throw new RenderRunError(
        "source_missing",
        `A source file of this render cannot be read (Asset ${assetId}).`,
      );
    const actual = sha256(bytes);
    // the manifest froze the checksum (pictures); a take's audio is checked against its own Asset row
    const expected = checksum ?? ref.checksum;
    if (expected && expected !== actual)
      throw new RenderRunError(
        "source_changed",
        "A source file changed since this render was requested; render the current revision again.",
      );
    const kind = sniffRenderInput(bytes);
    if (!kind)
      throw new RenderRunError("source_unsupported", "A source file is not a supported media format.");
    const file = `src-${assetId}.${kind.ext}`;
    await writeFile(path.join(dir, file), bytes);
    let hasAudio = false;
    if (["wav", "ogg", "flac", "mp3"].includes(kind.ext)) hasAudio = true;
    else if (kind.ext === "mp4" || kind.ext === "webm")
      hasAudio = (await this.renderer.probe(dir, file)).audioCodec != null;
    local.set(assetId, { file, demuxer: kind.demuxer, hasAudio });
  }

  /**
   * The smaller download copies of a finished episode (src/render/copies.ts). Each is planned from the episode's
   * length, encoded, and measured: one that comes out over its limit is made again 15% smaller, and dropped (with a
   * log line) if it is still over. The lease is renewed between copies (each can take minutes). A copy that cannot be
   * made never fails the render: the full file is the render.
   */
  private async makeCopies(
    render: EpisodeRender,
    leaseToken: string,
    dir: string,
    final: string,
    filename: string,
    full: Asset,
    hasAudio: boolean,
  ): Promise<Array<{ copy: RenderCopy; asset: Asset }>> {
    const made: Array<{ copy: RenderCopy; asset: Asset }> = [];
    for (const preset of this.deps.copyPresets ?? RENDER_COPY_PRESETS) {
      let plan = planCopy(preset, full.durationMs ?? 0, full.byteSize ?? 0, full.height ?? 0, hasAudio);
      if (!plan) continue;
      try {
        await this.deps.store.progress(render.id, leaseToken, { status: "verifying" }, this.iso());
        const out = `copy-${preset.id}.mp4`;
        let size = 0;
        for (let attempt = 0; attempt < 2; attempt++) {
          await this.renderer.encodeCopy(dir, final, out, plan);
          size = (await stat(path.join(dir, out))).size;
          if (size <= preset.limitBytes) break;
          plan = smaller(plan);
        }
        if (size > preset.limitBytes) {
          this.deps.logger?.(`render ${render.id}: copy ${preset.id} came out over its limit; not offered`);
          continue;
        }
        const probe = await this.renderer.probe(dir, out);
        const copyFilename = filename.replace(/\.mp4$/, `-${preset.id}.mp4`);
        const assetId = derivedAssetId(`episode-render-copy|${render.id}|${preset.id}`);
        const objectPath = `${render.projectId}/${assetId}/${copyFilename}`;
        await this.writeFile(objectPath, path.join(dir, out), "video/mp4");
        const now = this.iso();
        made.push({
          copy: {
            id: preset.id,
            label: preset.label,
            assetId,
            filename: copyFilename,
            byteSize: size,
            width: probe.width ?? 0,
            height: probe.height ?? plan.height,
            videoKbps: plan.videoKbps,
          },
          asset: {
            ...full,
            id: assetId,
            name: copyFilename,
            originalFilename: copyFilename,
            objectPath,
            byteSize: size,
            checksum: await sha256File(path.join(dir, out)),
            width: probe.width ?? null,
            height: probe.height ?? plan.height,
            tags: ["episode-render", "download-copy"],
            metadata: { ...full.metadata, copyOf: full.id, copy: preset.id, videoKbps: plan.videoKbps },
            createdAt: now,
            updatedAt: now,
          },
        });
        await rm(path.join(dir, out), { force: true });
      } catch (err) {
        this.deps.logger?.(
          `render ${render.id}: copy ${preset.id} could not be made (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    }
    return made;
  }

  /** Like write, for a file on disk: streamed when the storage can (the finished episode), else read whole. */
  private async writeFile(objectPath: string, filePath: string, contentType: string): Promise<void> {
    const { storage } = this.deps;
    const put = () =>
      storage.putFile
        ? storage.putFile(objectPath, filePath, contentType)
        : readFile(filePath).then((b) => storage.put(objectPath, b, contentType));
    try {
      await put();
    } catch {
      await storage.remove(objectPath);
      await put();
    }
  }

  /**
   * A cached picture (mp4) or sound (wav) of a piece, written into the temp dir as `file`; null when it is not cached
   * or does not verify (then its entry is dropped). A cache entry holds ONE file: its `videoPath` (the column's name
   * predates the split; a sound's entry has a .wav there and no `audioPath`).
   */
  private async reuseFile(projectId: string, key: string, ext: "mp4" | "wav", dir: string, file: string) {
    const { store, storage } = this.deps;
    const entry = await store.getSegment(projectId, key);
    if (!entry || !entry.videoPath.endsWith(`.${ext}`)) return null;
    const bytes = await storage.get(entry.videoPath);
    if (!bytes || sha256(bytes) !== entry.videoChecksum) {
      await store.dropSegment(projectId, key);
      return null;
    }
    await writeFile(path.join(dir, file), bytes);
    return file;
  }

  /** Stores a freshly rendered picture or sound in the cache under its key; returns the file name. */
  private async keep(
    projectId: string,
    key: string,
    ext: "mp4" | "wav",
    dir: string,
    file: string,
    piece: RenderPiece,
  ): Promise<string> {
    const bytes = await readFile(path.join(dir, file));
    const objectPath = segmentObjectPath(projectId, key, ext);
    await this.write(objectPath, bytes, ext === "mp4" ? "video/mp4" : "audio/wav");
    await this.deps.store.putSegment(
      {
        projectId,
        cacheKey: key,
        videoPath: objectPath,
        videoChecksum: sha256(bytes),
        audioPath: null,
        audioChecksum: null,
        frames: piece.frames,
        samples: piece.samples,
      },
      this.iso(),
    );
    return file;
  }
}

export class RenderRunError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RenderRunError";
  }
}

/** A short, path-free failure for the creator (codes for debugging; never a worker path or a credential). */
function describe(err: unknown): { code: string; message: string } {
  if (err instanceof RenderRunError) return { code: err.code, message: err.message };
  if (err instanceof RenderPlanError) return { code: err.code, message: err.message };
  if (err instanceof TitleFontError) return { code: "title_font_unavailable", message: err.message };
  if (err instanceof MediaError) return { code: `media_${err.code}`, message: err.message };
  const message = (err instanceof Error ? err.message : String(err))
    .replace(/[A-Za-z]:\\[^\s"']+|\/[^\s"']+/g, "<path>")
    .slice(0, 300);
  return { code: "render_failed", message: `The render failed: ${message}` };
}
