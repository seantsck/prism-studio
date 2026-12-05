import { describe, expect, it } from "vitest";
import { COPY_MARGIN, MB, RENDER_COPY_PRESETS, planCopy, smaller } from "../copies";

const [under500, under400, preview] = RENDER_COPY_PRESETS;
const EP1_MS = 914_000; // episode 1: 15:14
const EP1_FULL = 1_152 * MB; // its full-quality render

describe("download sizes, planned from the episode's length", () => {
  it("episode 1: each copy is planned to land under its limit, with audio counted", () => {
    for (const p of [under500!, under400!, preview!]) {
      const plan = planCopy(p, EP1_MS, EP1_FULL, 1080, true)!;
      const bytes = ((plan.videoKbps + plan.audioKbps) * 1000 * (EP1_MS / 1000)) / 8;
      expect(bytes).toBeLessThanOrEqual(p.limitBytes * COPY_MARGIN);
      expect(bytes).toBeGreaterThan(p.limitBytes * 0.5); // not needlessly small
    }
    expect(planCopy(under500!, EP1_MS, EP1_FULL, 1080, true)).toMatchObject({ height: 1080, videoKbps: 3898 });
    expect(planCopy(under400!, EP1_MS, EP1_FULL, 1080, true)).toMatchObject({ height: 720, videoKbps: 3093 });
  });

  it("no copy when the full file already fits, or when the episode is too long to look acceptable", () => {
    expect(planCopy(under500!, 60_000, 120 * MB, 1080, true)).toBeNull();
    expect(planCopy(preview!, 4 * 3600_000, 9_000 * MB, 1080, true)).toBeNull();
  });

  it("a short episode is never encoded above the cap, and never larger than the original frame", () => {
    expect(planCopy(under400!, 120_000, 600 * MB, 1080, true)!.videoKbps).toBe(5000);
    expect(planCopy(under500!, EP1_MS, EP1_FULL, 720, true)!.height).toBe(720);
  });

  it("without sound the whole allowance goes to the picture; a retry is 15% smaller", () => {
    const withSound = planCopy(under500!, EP1_MS, EP1_FULL, 1080, true)!;
    const silent = planCopy(under500!, EP1_MS, EP1_FULL, 1080, false)!;
    expect(silent.videoKbps - withSound.videoKbps).toBe(128);
    expect(smaller(withSound).videoKbps).toBe(Math.floor(withSound.videoKbps * 0.85));
  });
});
