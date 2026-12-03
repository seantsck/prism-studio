import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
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

const piece = (kind: AudioSource["kind"]): RenderPiece =>
  ({
    kind: "body",
    index: 0,
    startFrame: 0,
    frames: 48,
    startSample: 0,
    samples: 96_000,
    audio: [
      { kind, assetId: "tone", checksum: null, sourceStartMs: 0, offsetMs: 0, durationMs: 2000, itemId: "i" },
    ],
    cacheKey: kind,
  }) as unknown as RenderPiece;

describe("the render's mix of a shot's sound", () => {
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
});
