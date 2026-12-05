import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MUSIC_VOLUME } from "@/domain/edit/music";
import { toneWav } from "@/generation/providers/elevenlabs/fake-transport";
import { FfmpegEpisodeRenderer, type LocalSource } from "../ffmpeg-renderer";
import {
  DUCK_ATTACK_MS,
  DUCK_DEPTH,
  DUCK_RELEASE_MS,
  duckExpression,
  duckGainAt,
  duckRamps,
  LOUDNESS,
  parseLoudnormJson,
  speechStretches,
} from "@/domain/edit/mix";
import type { AudioSource, RenderPiece } from "../plan";

/** The mix (docs/render-mix.md): dips under speech, worked out from the plan, and one loudness for the episode. */
const dir = mkdtempSync(path.join(tmpdir(), "prism-mix-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("where the music steps down", () => {
  it("lines close together are one stretch of speech; far apart, two", () => {
    expect(
      speechStretches([
        { startMs: 5000, endMs: 6000 },
        { startMs: 1000, endMs: 2000 },
        { startMs: 2500, endMs: 3000 },
      ]),
    ).toEqual([
      { startMs: 1000, endMs: 3000 },
      { startMs: 5000, endMs: 6000 },
    ]);
  });

  it("a fragment gets the dips that reach into it, measured from its own start", () => {
    const s = [{ startMs: 10_000, endMs: 12_000 }];
    expect(duckRamps(0, 9_000, s)).toEqual([]);
    expect(duckRamps(9_000, 15_000, s)).toEqual([
      [1000 - DUCK_ATTACK_MS, 1000, 3000, 3000 + DUCK_RELEASE_MS],
    ]);
    // a fragment starting mid-line is down from its first moment: the dip is continuous across pieces
    const later = duckRamps(11_000, 15_000, s);
    expect(duckGainAt(later, 0.3, 0)).toBeCloseTo(0.3, 6);
    expect(duckGainAt(duckRamps(9_000, 15_000, s), 0.3, 2000)).toBeCloseTo(0.3, 6);
  });

  it("the gain: full where nobody speaks, the depth under speech, linear ramps; the deepest dip wins", () => {
    const ramps = duckRamps(0, 20_000, [{ startMs: 1000, endMs: 2000 }]);
    expect(duckGainAt(ramps, 0.3, 0)).toBe(1);
    expect(duckGainAt(ramps, 0.3, 1000 - DUCK_ATTACK_MS / 2)).toBeCloseTo(0.65, 6);
    expect(duckGainAt(ramps, 0.3, 1500)).toBeCloseTo(0.3, 6);
    expect(duckGainAt(ramps, 0.3, 2000 + DUCK_RELEASE_MS)).toBeCloseTo(1, 6);
    expect(duckExpression([], 0.3)).toBeNull();
    expect(duckExpression(ramps, 0.3)).toMatch(
      /^1-0\.7\*max\(0,min\(1,min\(\(t-0\.8\)\/0\.2,\(2\.6-t\)\/0\.6\)\)\)$/,
    );
  });

  it("reads the loudness measurement, and nothing from silence", () => {
    const out = `[Parsed_loudnorm_0 @ 0x1]\n{\n\t"input_i" : "-22.04",\n\t"input_tp" : "-3.10",\n\t"input_lra" : "12.50",\n\t"input_thresh" : "-32.41",\n\t"output_i" : "-16.0",\n\t"target_offset" : "0.12"\n}\n`;
    expect(parseLoudnormJson(out)).toMatchObject({ input_i: "-22.04", target_offset: "0.12" });
    expect(parseLoudnormJson(out.replace("-22.04", "-inf"))).toBeNull();
    expect(parseLoudnormJson("nothing")).toBeNull();
  });
});

const meanDb = (file: string, from?: number, to?: number): number => {
  const args = ["-hide_banner"];
  if (from != null) args.push("-ss", String(from));
  if (to != null) args.push("-to", String(to));
  args.push("-i", file, "-af", "volumedetect", "-f", "null", "-");
  const r = spawnSync("ffmpeg", args, { encoding: "utf8" });
  return Number(/mean_volume: (-?[\d.]+) dB/.exec(r.stderr)?.[1] ?? NaN);
};

describe("the mix, with the REAL ffmpeg", () => {
  it("music steps down about 10 dB while a line plays, and comes back after it", async () => {
    const file = path.join(dir, "tone.wav");
    writeFileSync(file, toneWav(4, 220));
    const sources = new Map<string, LocalSource>([["tone", { file, demuxer: "wav", hasAudio: true }]]);
    const music: AudioSource = {
      kind: "music",
      assetId: "tone",
      checksum: null,
      sourceStartMs: 0,
      offsetMs: 0,
      durationMs: 4000,
      itemId: "",
      // a line from 1.0 s to 2.0 s of this fragment
      duck: { depth: DUCK_DEPTH.music, ramps: duckRamps(0, 4000, [{ startMs: 1000, endMs: 2000 }]) },
    };
    const piece = {
      kind: "body",
      index: 0,
      startFrame: 0,
      frames: 96,
      startSample: 0,
      samples: 192_000,
      audio: [music],
      cacheKey: "m",
      soundKey: "m",
    } as unknown as RenderPiece;
    const out = path.join(dir, await new FfmpegEpisodeRenderer().renderSound(piece, dir, "ducked", sources));
    const before = meanDb(out, 0, 0.7);
    const under = meanDb(out, 1.1, 1.9);
    const after = meanDb(out, 3.0, 3.9);
    expect(before - under).toBeCloseTo(-20 * Math.log10(DUCK_DEPTH.music), 0);
    expect(after - before).toBeCloseTo(0, 0);
    // the music itself stays at its level below the lines
    expect(before).toBeLessThan(meanDb(file, 0, 0.7) + 20 * Math.log10(MUSIC_VOLUME) + 0.6);
  });

  it("the finished episode is set to the standard loudness", async () => {
    // two pieces: one quiet, one loud. Joined, the episode is measured and brought to the target level
    const quiet = path.join(dir, "q.wav");
    const loud = path.join(dir, "l.wav");
    writeFileSync(quiet, toneWav(3, 220));
    writeFileSync(loud, toneWav(3, 330));
    spawnSync("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-i",
      quiet,
      "-af",
      "volume=0.05",
      "-ar",
      "48000",
      "-ac",
      "2",
      path.join(dir, "p0.wav"),
    ]);
    spawnSync("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-i",
      loud,
      "-af",
      "volume=0.5",
      "-ar",
      "48000",
      "-ac",
      "2",
      path.join(dir, "p1.wav"),
    ]);
    for (const n of ["p0", "p1"])
      spawnSync("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=320x180:r=24:d=3",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-r",
        "24",
        path.join(dir, `${n}.mp4`),
      ]);
    const r = new FfmpegEpisodeRenderer();
    const profile = {
      fps: { num: 24, den: 1 },
      canvas: { width: 320, height: 180 },
      audio: { bitrate: "192k" },
    } as never;
    const final = await r.assemble(
      dir,
      [
        { video: "p0.mp4", audio: "p0.wav" },
        { video: "p1.mp4", audio: "p1.wav" },
      ],
      profile,
      true,
      "final.mp4",
    );
    const m = spawnSync(
      "ffmpeg",
      ["-hide_banner", "-i", path.join(dir, final), "-af", "loudnorm=print_format=json", "-f", "null", "-"],
      { encoding: "utf8" },
    );
    const measured = Number(parseLoudnormJson(m.stderr)?.input_i);
    expect(Math.abs(measured - LOUDNESS.integratedLufs)).toBeLessThan(1.5);
  });
});
