import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { seedWithFrame } from "@/domain/__tests__/production-frame-fixtures";
import { shotByCode } from "@/domain/__tests__/helpers";
import { buildShotContext } from "@/domain/context";
import { assembleGenerationPackage } from "@/domain/generation-package";
import { evaluateCompatibility } from "@/domain/generation/compatibility";
import { buildGenerationRequest } from "@/domain/generation/gate";
import { buildPromptPlan } from "@/domain/generation/prompt-plan";
import type { GenerationRequest } from "@/domain/generation/schemas";
import { toneWav } from "@/generation/providers/elevenlabs/fake-transport";
import { readGenerationConfig } from "../config";
import { createRegistry } from "../registry";
import { ffmpegDialogueTrack, type DialoguePlacement } from "../providers/runway/dialogue-track";
import { RunwayProvider } from "../providers/runway/adapter";
import type { ProviderContext } from "../provider";

/** Lip sync (docs/lip-sync.md): the shot's lines on one clip-long track, each where it plays. */
const env = { NODE_ENV: "test", PRISM_STUDIO_GENERATION_PROVIDERS: "runway" };
const registry = createRegistry(env, readGenerationConfig(env));
const ANIM = "animate_production_frame" as const;

describe("where each line plays in the clip", () => {
  it("a lip-syncing engine's request says where each take plays, from the shot's timing", () => {
    const { data } = seedWithFrame("3A");
    // a 6 s shot in 16:9, as Film makes it for this engine (whole seconds, a ratio it offers)
    const shot = shotByCode(data, "3A");
    shot.durationMode = "manual";
    shot.targetDurationMs = 6000;
    shot.composition.aspectRatio = "16:9";
    data.bible.aspectRatio = "16:9";
    const pkg = assembleGenerationPackage(buildShotContext(data, shot.id));
    const m = registry.model("runway", "seedance2_5")!;
    const compatibility = evaluateCompatibility(pkg, m, { purpose: ANIM });
    const plan = buildPromptPlan(pkg, compatibility.adaptation?.promptAdaptation, { purpose: ANIM });
    const request = buildGenerationRequest({
      pkg,
      model: m,
      compatibility,
      plan,
      idempotencyKey: "k-0000000001",
    });
    const spoken = pkg.timing.segments.filter((s) => s.kind === "dialogue" && s.audioAssetId);
    expect(spoken.length).toBeGreaterThan(0);
    expect(request.audioAssetIds.length).toBeGreaterThan(0);
    expect(request.audioTimeline).toEqual({
      durationMs: request.durationMs,
      placements: spoken.map((s) => ({
        assetId: s.audioAssetId,
        atMs: s.startMs,
        durationMs: Math.min(s.endMs, request.durationMs!) - s.startMs,
      })),
    });
    // an engine that takes no audio gets no timeline (its request is as before)
    const gen45 = registry.model("runway", "gen4.5")!;
    const c2 = evaluateCompatibility(pkg, gen45, { purpose: ANIM });
    const r2 = buildGenerationRequest({
      pkg,
      model: gen45,
      compatibility: c2,
      plan: buildPromptPlan(pkg, c2.adaptation?.promptAdaptation, { purpose: ANIM }),
      idempotencyKey: "k-0000000002",
    });
    expect(r2.audioAssetIds).toEqual([]);
    expect(r2).not.toHaveProperty("audioTimeline");
  });
});

describe("the dialogue track, with the REAL ffmpeg", () => {
  it("is exactly the clip's length, silent where nobody speaks, each take where it plays", async () => {
    const take = (seconds: number, hz: number): DialoguePlacement["audio"] => ({
      bytes: new Uint8Array(toneWav(seconds, hz)),
      mime: "audio/wav",
      filename: "take.wav",
    });
    const track = await ffmpegDialogueTrack(
      [
        { audio: take(1, 220), atMs: 500, durationMs: 1000 },
        { audio: take(2, 330), atMs: 2500, durationMs: 1200 },
      ],
      5000,
    );
    expect(track.mime).toBe("audio/wav");
    const file = `/tmp/prism-dialogue-test-${process.pid}.wav`;
    await import("node:fs/promises").then((fs) => fs.writeFile(file, track.bytes));
    const probe = spawnSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "format=duration:stream=sample_rate,channels", "-of", "json", file],
      { encoding: "utf8" },
    );
    const info = JSON.parse(probe.stdout) as {
      format: { duration: string };
      streams: Array<{ sample_rate: string; channels: number }>;
    };
    expect(Number(info.format.duration)).toBeCloseTo(5, 2);
    expect(info.streams[0]).toMatchObject({ sample_rate: "24000", channels: 1 });
    const level = (from: number, to: number) =>
      Number(
        /mean_volume: (-?[\d.]+) dB/.exec(
          spawnSync(
            "ffmpeg",
            [
              "-hide_banner",
              "-ss",
              String(from),
              "-to",
              String(to),
              "-i",
              file,
              "-af",
              "volumedetect",
              "-f",
              "null",
              "-",
            ],
            { encoding: "utf8" },
          ).stderr,
        )?.[1] ?? "-999",
      );
    expect(level(0, 0.45)).toBeLessThan(-80); // before the first line: silence
    expect(level(0.6, 1.4)).toBeGreaterThan(-30); // the first take
    expect(level(1.6, 2.4)).toBeLessThan(-80); // between the lines
    expect(level(2.6, 3.6)).toBeGreaterThan(-30); // the second take, cut at 1.2 s
    expect(level(3.8, 5)).toBeLessThan(-80); // after it
  });
});

describe("the Runway adapter sends ONE track to a lip-syncing engine", () => {
  it("lays the takes out on one track and sends it inline as the reference audio", async () => {
    const created: Array<Record<string, unknown>> = [];
    const client = {
      textToVideo: {
        create: async (body: Record<string, unknown>) => {
          created.push(body);
          return { id: "task_1" };
        },
      },
      imageToVideo: {
        create: async (body: Record<string, unknown>) => {
          created.push(body);
          return { id: "task_1" };
        },
      },
      textToImage: { create: async () => ({ id: "x" }) },
      tasks: { retrieve: async () => ({ id: "task_1", status: "PENDING" }), delete: async () => undefined },
    };
    const built: Array<{ placements: number; durationMs: number }> = [];
    const provider = new RunwayProvider({
      env: {
        NODE_ENV: "test",
        PRISM_STUDIO_GENERATION_PROVIDERS: "runway",
        RUNWAYML_API_SECRET: "key_test_0123456789abcdef0123456789",
        PRISM_STUDIO_ALLOW_PAID_GENERATION: "true",
        PRISM_STUDIO_MAX_GENERATION_USD: "5",
      },
      clientFactory: () => client as never,
      dialogueTrack: async (placements, durationMs) => {
        built.push({ placements: placements.length, durationMs });
        return { bytes: new Uint8Array([82, 73, 70, 70]), mime: "audio/wav" };
      },
    });
    const request: GenerationRequest = {
      schemaVersion: 1,
      modality: "text_to_video",
      provider: "runway",
      modelId: "seedance2_5",
      prompt: { positive: "x", negative: "" },
      durationMs: 5000,
      resolution: { width: 1280, height: 720 },
      aspectRatio: "16:9",
      fps: null,
      seed: null,
      references: [],
      startFrameAssetId: null,
      endFrameAssetId: null,
      audioAssetIds: ["00000000-0000-4000-8000-00000000a001", "00000000-0000-4000-8000-00000000a002"],
      audioTimeline: {
        durationMs: 5000,
        placements: [
          { assetId: "00000000-0000-4000-8000-00000000a001", atMs: 300, durationMs: 1200 },
          { assetId: "00000000-0000-4000-8000-00000000a002", atMs: 1800, durationMs: 2000 },
        ],
      },
      providerOptions: {},
      idempotencyKey: "runway-test-key-0001",
    };
    const ctx: ProviderContext = {
      now: () => new Date("2026-12-05T00:00:00Z"),
      assets: {
        read: async () => ({ bytes: new Uint8Array([1, 2, 3]), mime: "audio/mpeg", filename: "take.mp3" }),
      },
    };
    const plan = {
      version: 1 as const,
      sections: [{ key: "subject" as const, title: "Subject", lines: ["3A"] }],
    };
    await provider.submit(request, plan, ctx);
    expect(built).toEqual([{ placements: 2, durationMs: 5000 }]);
    expect(created).toHaveLength(1);
    expect(created[0]!.referenceAudio).toEqual([
      { type: "audio", uri: `data:audio/wav;base64,${Buffer.from([82, 73, 70, 70]).toString("base64")}` },
    ]);
  });
});
