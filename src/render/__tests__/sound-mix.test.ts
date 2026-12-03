import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BACKGROUND_VOLUME, MUSIC_VOLUME } from "@/domain/edit/music";
import { SOUND_VOLUME } from "@/domain/edit/playback";
import { toneWav } from "@/generation/providers/elevenlabs/fake-transport";
import { FfmpegEpisodeRenderer, type LocalSource } from "../ffmpeg-renderer";
import type { AudioSource, RenderPiece } from "../plan";

/** Sound (docs/sound.md), with the REAL ffmpeg: a Shot's sound is mixed at SOUND_VOLUME, a line at full level. */
const dir = mkdtempSync(path.join(tmpdir(), "prism-sound-mix-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const meanDb = (file: string): number => {
  // volumedetect reports on stderr
  const r = spawnSync("ffmpeg", ["-hide_banner", "-i", file, "-af", "volumedetect", "-f", "null", "-"], {
    encoding: "utf8",
  });
  return Number(/mean_volume: (-?[\d.]+) dB/.exec(r.stderr)?.[1] ?? NaN);
};

const piece = (kind: AudioSource["kind"], extra: Partial<AudioSource> = {}): RenderPiece =>
  ({
    kind: "body",
    index: 0,
    startFrame: 0,
    frames: 48,
    startSample: 0,
    samples: 96_000,
    audio: [
      {
        kind,
        assetId: "tone",
        checksum: null,
        sourceStartMs: 0,
        offsetMs: 0,
        durationMs: 2000,
        itemId: "i",
        ...extra,
      },
    ],
    cacheKey: kind,
  }) as unknown as RenderPiece;

describe("the render's mix of a shot's sound and a scene's music", () => {
  it("plays a shot's sound about 9 dB below the same file placed as a line", async () => {
    const file = path.join(dir, "tone.wav");
    writeFileSync(file, toneWav(2, 220));
    const sources = new Map<string, LocalSource>([["tone", { file, demuxer: "wav", hasAudio: true }]]);
    const r = new FfmpegEpisodeRenderer();
    const line = await r.renderSound(piece("take"), dir, "line", sources);
    const sound = await r.renderSound(piece("sound"), dir, "sound", sources);
    const drop = meanDb(path.join(dir, line)) - meanDb(path.join(dir, sound));
    expect(drop).toBeCloseTo(-20 * Math.log10(SOUND_VOLUME), 0);
  });

  it("plays a scene's music about 14 dB below a line, and fades it to silence at its run's end", async () => {
    const file = path.join(dir, "tone.wav");
    writeFileSync(file, toneWav(2, 220));
    const sources = new Map<string, LocalSource>([["tone", { file, demuxer: "wav", hasAudio: true }]]);
    const r = new FfmpegEpisodeRenderer();
    const line = await r.renderSound(piece("take"), dir, "line2", sources);
    const music = await r.renderSound(piece("music"), dir, "music", sources);
    expect(meanDb(path.join(dir, line)) - meanDb(path.join(dir, music))).toBeCloseTo(
      -20 * Math.log10(MUSIC_VOLUME),
      0,
    );
    // a 1 s fade ending with the fragment: the last half second is quieter still, and the very end is silent
    const faded = await r.renderSound(
      piece("music", { fadeOut: { endAfterMs: 2000, fadeMs: 1000 } }),
      dir,
      "faded",
      sources,
    );
    const tail = path.join(dir, "tail.wav");
    spawnSync("ffmpeg", ["-v", "error", "-y", "-ss", "1.5", "-i", path.join(dir, faded), tail]);
    expect(meanDb(path.join(dir, music)) - meanDb(tail)).toBeGreaterThan(6);
  });

  it("plays a scene's background about 12 dB below a line, and fades it at its run's end", async () => {
    const file = path.join(dir, "tone.wav");
    writeFileSync(file, toneWav(2, 220));
    const sources = new Map<string, LocalSource>([["tone", { file, demuxer: "wav", hasAudio: true }]]);
    const r = new FfmpegEpisodeRenderer();
    const line = await r.renderSound(piece("take"), dir, "line3", sources);
    const bg = await r.renderSound(piece("background"), dir, "bg", sources);
    expect(meanDb(path.join(dir, line)) - meanDb(path.join(dir, bg))).toBeCloseTo(
      -20 * Math.log10(BACKGROUND_VOLUME),
      0,
    );
    const faded = await r.renderSound(
      piece("background", { fadeOut: { endAfterMs: 2000, fadeMs: 400 } }),
      dir,
      "bgfaded",
      sources,
    );
    const tail = path.join(dir, "bgtail.wav");
    spawnSync("ffmpeg", ["-v", "error", "-y", "-ss", "1.8", "-i", path.join(dir, faded), tail]);
    expect(meanDb(path.join(dir, bg)) - meanDb(tail)).toBeGreaterThan(6);
  });
});
