import { describe, expect, it } from "vitest";
import type { EpisodeRender } from "@/render/repository";
import { renderJobOf } from "../episode-render-model";

const T0 = Date.parse("2026-12-04T12:00:00Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();
const render = (over: Partial<EpisodeRender>): EpisodeRender =>
  ({
    id: "r1",
    number: 1,
    status: "queued",
    segmentsTotal: 40,
    segmentsDone: 0,
    errorMessage: null,
    createdAt: at(0),
    startedAt: null,
    ...over,
  }) as EpisodeRender;

describe("the episode video's progress, in plain words", () => {
  it("waits for the render worker, and says so plainly once it has waited too long", () => {
    expect(renderJobOf(render({}), T0 + 60_000)).toMatchObject({
      state: "waiting",
      fraction: 0,
      stuck: false,
    });
    expect(renderJobOf(render({}), T0 + 6 * 60_000).stuck).toBe(true);
  });

  it("names the part being made, and gives time left only once a part is done, at its own pace", () => {
    const first = renderJobOf(render({ status: "rendering_segments", startedAt: at(0) }), T0 + 30_000);
    expect(first.stage).toMatch(/^Making part 1 of 40/);
    expect(first.timeLeft).toBe("working out how long it will take");
    // 10 parts in 10 min → 30 left ≈ 30 min, plus a minute to join them
    const later = renderJobOf(
      render({ status: "rendering_segments", startedAt: at(0), segmentsDone: 10 }),
      T0 + 10 * 60_000,
    );
    expect(later.stage).toMatch(/^Making part 11 of 40/);
    expect(later.timeLeft).toBe("about 31 min left");
    expect(later.fraction).toBeCloseTo(0.225);
  });

  it("joins, checks, finishes, and fails in words", () => {
    expect(
      renderJobOf(render({ status: "assembling", startedAt: at(0), segmentsDone: 40 }), T0).stage,
    ).toMatch(/Joining the parts/);
    expect(
      renderJobOf(render({ status: "verifying", startedAt: at(0), segmentsDone: 40 }), T0).fraction,
    ).toBe(0.97);
    expect(renderJobOf(render({ status: "completed", segmentsDone: 40 }), T0)).toMatchObject({
      state: "done",
      fraction: 1,
    });
    expect(renderJobOf(render({ status: "failed", errorMessage: "ffmpeg failed" }), T0)).toMatchObject({
      state: "failed",
      stage: "ffmpeg failed",
    });
  });
});
