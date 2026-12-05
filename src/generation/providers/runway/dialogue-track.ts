import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import type { AssetBytes } from "../../provider";

const exec = promisify(execFile);

/**
 * LIP SYNC (docs/lip-sync.md): the shot's lines laid out on ONE track as long as the clip, each recorded take starting
 * exactly where it plays in the shot, silence between. An engine that moves mouths to reference audio (Seedance 2.5)
 * is given this track, so the mouths move when the words play in the edit. The track only guides the picture: the
 * episode's sound is still the recorded takes themselves.
 */
export interface DialoguePlacement {
  audio: AssetBytes;
  /** where the take starts in the clip */
  atMs: number;
  /** how much of the take plays (from its start) */
  durationMs: number;
}

export type DialogueTrackBuilder = (
  placements: readonly DialoguePlacement[],
  durationMs: number,
) => Promise<{ bytes: Uint8Array; mime: "audio/wav" }>;

/** 24 kHz mono PCM: speech only, small enough to send inline (10 s ≈ 0.5 MB). */
const RATE = 24_000;

function extension(mime: string | null, filename: string): string {
  const fromName = extname(filename).toLowerCase();
  if ([".wav", ".mp3", ".m4a", ".ogg", ".opus", ".flac", ".webm"].includes(fromName)) return fromName;
  if (mime?.includes("mpeg") || mime?.includes("mp3")) return ".mp3";
  if (mime?.includes("wav")) return ".wav";
  if (mime?.includes("ogg")) return ".ogg";
  if (mime?.includes("mp4") || mime?.includes("m4a")) return ".m4a";
  return ".audio";
}

const sec = (ms: number) => (Math.max(0, ms) / 1000).toFixed(3);

export const ffmpegDialogueTrack: DialogueTrackBuilder = async (placements, durationMs) => {
  if (!(durationMs > 0)) throw new Error("A dialogue track needs a length.");
  const dir = await mkdtemp(join(tmpdir(), "prism-dialogue-"));
  try {
    const args = ["-hide_banner", "-nostdin", "-v", "error"];
    const chains: string[] = [];
    for (const [i, p] of placements.entries()) {
      const file = join(dir, `take-${i}${extension(p.audio.mime, p.audio.filename)}`);
      await writeFile(file, p.audio.bytes);
      args.push("-i", file);
      chains.push(
        `[${i}:a]atrim=start=0:duration=${sec(p.durationMs)},asetpts=PTS-STARTPTS,aresample=${RATE},` +
          `aformat=sample_fmts=fltp:channel_layouts=mono,adelay=delays=${Math.round(p.atMs)}:all=1[a${i}]`,
      );
    }
    const out = join(dir, "dialogue.wav");
    // silence for the whole clip underneath, so the track is exactly the clip's length even with no line at its end
    args.push("-f", "lavfi", "-i", `anullsrc=r=${RATE}:cl=mono`);
    const silence = placements.length;
    chains.push(`[${silence}:a]atrim=duration=${sec(durationMs)}[sil]`);
    chains.push(
      `[sil]${placements.map((_, i) => `[a${i}]`).join("")}amix=inputs=${placements.length + 1}:normalize=0:duration=first:dropout_transition=0,` +
        `atrim=duration=${sec(durationMs)}[out]`,
    );
    args.push(
      "-filter_complex",
      chains.join(";"),
      "-map",
      "[out]",
      "-c:a",
      "pcm_s16le",
      "-ar",
      String(RATE),
      "-ac",
      "1",
      "-y",
      out,
    );
    await exec("ffmpeg", args, { maxBuffer: 4 * 1024 * 1024, timeout: 60_000 });
    return { bytes: new Uint8Array(await readFile(out)), mime: "audio/wav" };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};
