import { describe, expect, it } from "vitest";
import { MemoryPictureChecks, type NewCheck } from "@/data/picture-checks";
import type { PictureCheckBrief } from "@/domain/picture-check";
import {
  OpenAITransportError,
  type OpenAIRequest,
  type OpenAIResponse,
  type OpenAITransport,
} from "@/continuity/providers/openai/transport";
import { PictureChecker, pictureCheckKey, readPictureCheckerConfig } from "../picture-checker";

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };
const brief: PictureCheckBrief = {
  v: 1,
  shotCode: "4F",
  moment: "Finding the timing",
  style: "anime",
  drawn: true,
  people: [{ name: "Sean", outfit: "red jersey", refs: [0] }],
  speaker: null,
  place: null,
  refLabels: ["Sean: main reference picture"],
};
const check = (over: Partial<NewCheck> = {}): NewCheck => ({
  projectId: "p",
  userId: "u",
  shotId: "s",
  frameAssetId: "frame",
  referenceAssetIds: ["ref"],
  brief,
  estimateUsd: 0.0015,
  ...over,
});
const answer = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    style_matches: "no",
    style_note: "photographic",
    people_seen: 1,
    single_image: true,
    characters: [{ name: "Sean", present: "yes", same_person: "yes", outfit_matches: "yes", note: "" }],
    speaker_visible: "no_speaker",
    lettering: false,
    other_problems: [],
    ...over,
  });

class Fake implements OpenAITransport {
  sent: OpenAIRequest[] = [];
  constructor(private readonly reply: () => Promise<Partial<OpenAIResponse>>) {}
  async create(req: OpenAIRequest): Promise<OpenAIResponse> {
    this.sent.push(req);
    return {
      text: null,
      status: "completed",
      incompleteReason: null,
      refusal: null,
      usage: {
        inputTokens: 6000,
        outputTokens: 400,
        reasoningTokens: 100,
        cachedTokens: 0,
        totalTokens: 6400,
      },
      responseId: "r",
      modelVersion: "gpt-6-luna-2026-10-01",
      ...(await this.reply()),
    };
  }
}

function setup(
  transport: OpenAITransport | null,
  opts: { enabled?: boolean; max?: number; stored?: boolean } = {},
) {
  const store = new MemoryPictureChecks(async (ids) =>
    ids.map((id) => ({ id, objectPath: `p/${id}.png`, mime: "image/png" })),
  );
  const checker = new PictureChecker(
    store,
    async () => (opts.stored === false ? null : new Uint8Array([1, 2, 3])),
    transport,
    { enabled: opts.enabled ?? true, maxUsdPerCheck: opts.max ?? 0.02 },
    quiet,
    async () => null,
    0,
  );
  return { store, checker };
}

describe("the worker's picture checks", () => {
  it("sends the picture first, then each reference with its label, once; stores what was found and its cost", async () => {
    const fake = new Fake(async () => ({ text: answer() }));
    const { store, checker } = setup(fake);
    await store.request([check()]);
    expect(await checker.round()).toBe(1);
    expect(fake.sent).toHaveLength(1);
    const parts = fake.sent[0]!.input[0]!.content;
    expect(parts.map((p) => p.type)).toEqual([
      "input_text",
      "input_text",
      "input_image",
      "input_text",
      "input_image",
    ]);
    expect(parts[3]).toMatchObject({ text: "Image 2 = Sean: main reference picture." });
    expect(fake.sent[0]!.model).toBe("gpt-6-luna");
    const [c] = store.checks;
    expect(c).toMatchObject({ status: "done", verdict: "needs_a_look", model: "gpt-6-luna-2026-10-01" });
    expect(c!.result!.problems[0]).toMatchObject({
      kind: "style",
      text: "Not in the series style: photographic",
    });
    expect(c!.costUsd).toBeCloseTo((6000 * 0.1 + 400 * 0.5) / 1e6, 9);
    expect(await checker.round()).toBe(0);
  });

  it("switched off on the server: fails at once and sends nothing", async () => {
    const fake = new Fake(async () => ({ text: answer() }));
    const { store, checker } = setup(fake, { enabled: false });
    await store.request([check()]);
    await checker.round();
    expect(fake.sent).toHaveLength(0);
    expect(store.checks[0]).toMatchObject({
      status: "failed",
      error: "Picture checks are switched off on this server.",
    });
  });

  it("refuses a check estimated above the server's limit, before anything is sent", async () => {
    const fake = new Fake(async () => ({ text: answer() }));
    const { store, checker } = setup(fake, { max: 0.001 });
    await store.request([check({ estimateUsd: 0.0015 })]);
    await checker.round();
    expect(fake.sent).toHaveLength(0);
    expect(store.checks[0]!.error).toMatch(/above the server's limit/);
  });

  it("a picture that is not stored is not sent", async () => {
    const fake = new Fake(async () => ({ text: answer() }));
    const { store, checker } = setup(fake, { stored: false });
    await store.request([check()]);
    await checker.round();
    expect(fake.sent).toHaveLength(0);
    expect(store.checks[0]!.error).toMatch(/not stored/);
  });

  it("an unreadable answer fails, with its cost kept; an unclear outcome is never sent again", async () => {
    const bad = new Fake(async () => ({ text: "{not json" }));
    const a = setup(bad);
    await a.store.request([check()]);
    await a.checker.round();
    expect(a.store.checks[0]).toMatchObject({
      status: "failed",
      error: "The check's answer could not be read.",
    });
    expect(a.store.checks[0]!.costUsd).toBeGreaterThan(0);

    const lost = new Fake(async () => {
      throw new OpenAITransportError("timeout", null, "timed out");
    });
    const b = setup(lost);
    await b.store.request([check()]);
    await b.checker.round();
    await b.checker.round();
    expect(lost.sent).toHaveLength(1);
    expect(b.store.checks[0]!.error).toMatch(/not sent again/);
  });

  it("runs a few at a time, oldest first", async () => {
    const fake = new Fake(async () => ({ text: answer({ style_matches: "yes" }) }));
    const { store, checker } = setup(fake);
    await store.request([
      check({ shotId: "a" }),
      check({ shotId: "b" }),
      check({ shotId: "c" }),
      check({ shotId: "d" }),
    ]);
    expect(await checker.round()).toBe(3);
    expect(await checker.round()).toBe(1);
    expect(store.checks.every((c) => c.status === "done" && c.verdict === "looks_right")).toBe(true);
  });

  it("is off unless switched on, with a small ceiling by default", () => {
    expect(readPictureCheckerConfig({})).toEqual({ enabled: false, maxUsdPerCheck: 0.02 });
    expect(
      readPictureCheckerConfig({
        PRISM_STUDIO_PICTURE_CHECKS: "on",
        PRISM_STUDIO_PICTURE_CHECK_MAX_USD: "5",
      }),
    ).toEqual({
      enabled: true,
      maxUsdPerCheck: 1,
    });
  });
});

describe("the picture checks' key", () => {
  it("uses its own key, else the picture engine's, else none", () => {
    const own = "sk-test-check-not-real";
    const image = "sk-test-image-not-real";
    expect(
      pictureCheckKey({
        PRISM_STUDIO_PROVIDER_OPENAI_CHECK_API_KEY: own,
        PRISM_STUDIO_PROVIDER_OPENAI_IMAGE_API_KEY: image,
      }),
    ).toBe(own);
    expect(pictureCheckKey({ PRISM_STUDIO_PROVIDER_OPENAI_IMAGE_API_KEY: image })).toBe(image);
    expect(
      pictureCheckKey({ PRISM_STUDIO_PROVIDER_OPENAI_CHECK_API_KEY: "  ", PRISM_STUDIO_PROVIDER_OPENAI_IMAGE_API_KEY: image }),
    ).toBe(image);
    expect(pictureCheckKey({ PRISM_STUDIO_PROVIDER_OPENAI_STORY_API_KEY: "sk-test-story" })).toBeNull();
  });
});
