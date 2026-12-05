import {
  CHECK_ANSWER_SCHEMA,
  CHECK_FRAME_MAX_PX,
  CHECK_INSTRUCTIONS,
  CHECK_REFERENCE_MAX_PX,
  checkCostUsd,
  checkQuestion,
  judgeCheck,
  MAX_CHECK_OUTPUT_TOKENS,
  parseCheckAnswer,
  PICTURE_CHECK_MODEL,
} from "@/domain/picture-check";
import type { PictureCheck, PictureCheckWorker } from "@/data/picture-checks";
import {
  OpenAITransportError,
  type OpenAIContentPart,
  type OpenAITransport,
} from "@/continuity/providers/openai/transport";
import type { GenerationLogger } from "./log";

/**
 * The worker's side of picture checks (docs/picture-checks.md). From the worker's loop it claims queued checks a few at
 * a time, sends each picture with its references to the vision model ONCE (an unclear outcome is never re-sent), and
 * writes back what was found. A check that cannot run says why; nothing here ever stops the worker.
 */
/**
 * The checks' own OpenAI key, on the workers project only. Deliberately NOT the Story worker's key: the generation
 * worker never reads a Story credential (phase5b-boundaries). The owner may give it the same value.
 */
export const PICTURE_CHECK_SECRET_ENV = "PRISM_STUDIO_PROVIDER_OPENAI_CHECK_API_KEY";
/** Without its own key, a check uses the picture engine's OpenAI key, which the generation worker already holds. */
export const PICTURE_CHECK_FALLBACK_SECRET_ENV = "PRISM_STUDIO_PROVIDER_OPENAI_IMAGE_API_KEY";

/** The key the checks use: their own when set, else the picture engine's; null when neither is set. */
export function pictureCheckKey(env: Record<string, string | undefined>): string | null {
  return env[PICTURE_CHECK_SECRET_ENV]?.trim() || env[PICTURE_CHECK_FALLBACK_SECRET_ENV]?.trim() || null;
}

export interface PictureCheckerConfig {
  /** PRISM_STUDIO_PICTURE_CHECKS=on: off, every check fails at once saying the checks are switched off */
  enabled: boolean;
  /** the most one check may cost (provider cost, USD); a check estimated above it is refused */
  maxUsdPerCheck: number;
}

export function readPictureCheckerConfig(env: Record<string, string | undefined>): PictureCheckerConfig {
  const max = Number(env.PRISM_STUDIO_PICTURE_CHECK_MAX_USD ?? "0.02");
  return {
    enabled: env.PRISM_STUDIO_PICTURE_CHECKS === "on",
    maxUsdPerCheck: Number.isFinite(max) && max > 0 ? Math.min(max, 1) : 0.02,
  };
}

/** Reads an image's bytes; null when it is not stored. */
export type ReadObject = (objectPath: string) => Promise<Uint8Array | null>;
/** Makes an image no larger than `maxPx` on its longest side (JPEG); returns the input when it cannot. */
export type Shrink = (
  bytes: Uint8Array,
  maxPx: number,
) => Promise<{ bytes: Uint8Array; mime: string } | null>;

const LEASE_SECONDS = 180;
const TIMEOUT_MS = 90_000;

export const sharpShrink: Shrink = async (bytes, maxPx) => {
  try {
    const sharp = (await import("sharp")).default;
    const out = await sharp(bytes)
      .rotate()
      .resize({ width: maxPx, height: maxPx, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
    return { bytes: new Uint8Array(out), mime: "image/jpeg" };
  } catch {
    return null;
  }
};

const failText = (err: unknown): string => {
  if (err instanceof OpenAITransportError) {
    if (err.category === "config") return "The AI account is out of credit or over its limit.";
    if (err.category === "auth") return "The AI key was refused.";
    if (err.category === "rate_limit" || err.category === "overloaded")
      return "The AI was busy; check this picture again.";
    if (err.category === "timeout" || err.category === "network" || err.category === "outcome_unknown")
      return "No clear answer came back (not sent again); check this picture again.";
    return "The AI could not check this picture.";
  }
  return "The check could not run.";
};

export class PictureChecker {
  private last = 0;
  private busy = false;
  constructor(
    private readonly store: PictureCheckWorker,
    private readonly read: ReadObject,
    private readonly transport: OpenAITransport | null,
    private readonly config: PictureCheckerConfig,
    private readonly log: GenerationLogger,
    private readonly shrink: Shrink = sharpShrink,
    private readonly everyMs = 3_000,
    private readonly atOnce = 3,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** called from the worker's loop: a round at most every `everyMs`, one round at a time */
  async maybeCheck(): Promise<void> {
    const t = this.now().getTime();
    if (this.busy || t - this.last < this.everyMs) return;
    this.busy = true;
    this.last = t;
    try {
      await this.round();
    } catch (err) {
      this.log.warn({ event: "picture_check_round_failed", note: (err as Error).message });
    } finally {
      this.busy = false;
    }
  }

  /** claims up to `atOnce` checks and runs them side by side; returns how many ran */
  async round(): Promise<number> {
    const claimed: PictureCheck[] = [];
    for (let i = 0; i < this.atOnce; i++) {
      const c = await this.store.claim(LEASE_SECONDS, this.now());
      if (!c) break;
      claimed.push(c);
    }
    await Promise.all(claimed.map((c) => this.run(c)));
    return claimed.length;
  }

  private async fail(c: PictureCheck, error: string, extra: { model?: string; costUsd?: number } = {}) {
    await this.store.finish(
      c.id,
      {
        status: "failed",
        verdict: null,
        result: null,
        model: extra.model ?? null,
        costUsd: extra.costUsd ?? null,
        error,
      },
      this.now(),
    );
  }

  async run(c: PictureCheck): Promise<void> {
    try {
      if (!this.config.enabled || !this.transport)
        return await this.fail(c, "Picture checks are switched off on this server.");
      if (c.estimateUsd > this.config.maxUsdPerCheck)
        return await this.fail(
          c,
          `This check could cost up to $${c.estimateUsd.toFixed(4)}, above the server's limit of $${this.config.maxUsdPerCheck.toFixed(4)} a check.`,
        );
      const assets = new Map(
        (await this.store.assetsOf([c.frameAssetId, ...c.referenceAssetIds])).map((a) => [a.id, a]),
      );
      const image = async (id: string, maxPx: number): Promise<string | null> => {
        const a = assets.get(id);
        if (!a?.objectPath) return null;
        const raw = await this.read(a.objectPath);
        if (!raw) return null;
        const small = await this.shrink(raw, maxPx);
        const bytes = small?.bytes ?? raw;
        const mime = small?.mime ?? a.mime ?? "image/png";
        return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
      };
      const frame = await image(c.frameAssetId, CHECK_FRAME_MAX_PX);
      if (!frame) return await this.fail(c, "The picture is not stored, so it could not be checked.");
      const content: OpenAIContentPart[] = [
        { type: "input_text", text: checkQuestion(c.brief) },
        { type: "input_text", text: "Image 1 = the frame to check." },
        { type: "input_image", imageUrl: frame, detail: "auto" },
      ];
      for (const [i, id] of c.referenceAssetIds.entries()) {
        const url = await image(id, CHECK_REFERENCE_MAX_PX);
        if (!url) continue;
        content.push({
          type: "input_text",
          text: `Image ${i + 2} = ${c.brief.refLabels[i] ?? "reference"}.`,
        });
        content.push({ type: "input_image", imageUrl: url, detail: "auto" });
      }
      const res = await this.transport.create({
        model: PICTURE_CHECK_MODEL,
        instructions: CHECK_INSTRUCTIONS,
        input: [{ role: "user", content }],
        jsonSchema: CHECK_ANSWER_SCHEMA,
        schemaName: "picture_check",
        maxOutputTokens: MAX_CHECK_OUTPUT_TOKENS,
        reasoningEffort: "low",
        timeoutMs: TIMEOUT_MS,
      });
      const costUsd = checkCostUsd(res.usage?.inputTokens ?? 0, res.usage?.outputTokens ?? 0);
      const model = res.modelVersion ?? PICTURE_CHECK_MODEL;
      let answer = null;
      try {
        answer = res.text ? parseCheckAnswer(JSON.parse(res.text)) : null;
      } catch {
        answer = null;
      }
      if (!answer)
        return await this.fail(
          c,
          res.refusal ? "The AI declined to check this picture." : "The check's answer could not be read.",
          { model, costUsd },
        );
      const judged = judgeCheck(c.brief, answer);
      await this.store.finish(
        c.id,
        {
          status: "done",
          verdict: judged.verdict,
          result: { ...judged, answer },
          model,
          costUsd,
          error: null,
        },
        this.now(),
      );
      this.log.info({
        event: "picture_check_done",
        note: `check ${c.id}: ${judged.verdict} (${judged.problems.length} problems), $${costUsd.toFixed(5)}`,
      });
    } catch (err) {
      this.log.warn({ event: "picture_check_failed", note: `check ${c.id}: ${(err as Error).message}` });
      await this.fail(c, failText(err)).catch(() => undefined);
    }
  }
}
