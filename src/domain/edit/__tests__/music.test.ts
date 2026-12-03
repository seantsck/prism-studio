import { describe, expect, it } from "vitest";
import type { EditItem, EpisodeEdit } from "../model";
import { MUSIC_FADE_MS, musicFadeGain, musicRuns } from "../music";

/** Music (docs/music.md): each scene's music plays over each RUN of its items, fading out at the run's end. */
const item = (id: string, shotId: string, ms: number): EditItem => ({
  id,
  shotId,
  visual: { kind: "none", durationMs: ms },
  sourceAudio: "muted",
  performance: [],
  performanceBasis: null,
});
const scene: Record<string, string> = { a1: "A", a2: "A", b1: "B", a3: "A", c1: "C" };
const edit = (music: EpisodeEdit["music"]): EpisodeEdit => ({
  id: "e",
  projectId: "p",
  episodeId: "ep",
  editRate: { num: 24, den: 1 },
  revision: 1,
  // A A B A C: scene A is intercut with B
  items: [
    item("i1", "a1", 3000),
    item("i2", "a2", 2000),
    item("i3", "b1", 1500),
    item("i4", "a3", 1200),
    item("i5", "c1", 4000),
  ],
  titles: [],
  music,
});
const sceneOf = (shotId: string) => scene[shotId] ?? null;

describe("music runs", () => {
  it("one run per stretch of a scene; an intercut scene starts its music again; a silent scene has none", () => {
    const runs = musicRuns(
      edit([
        { sceneId: "A", attemptId: "m1", assetId: "f1" },
        { sceneId: "B", attemptId: "m2", assetId: "f2" },
      ]),
      sceneOf,
    );
    expect(runs).toEqual([
      { sceneId: "A", attemptId: "m1", assetId: "f1", startMs: 0, endMs: 5000, fadeMs: MUSIC_FADE_MS },
      { sceneId: "B", attemptId: "m2", assetId: "f2", startMs: 5000, endMs: 6500, fadeMs: 750 },
      { sceneId: "A", attemptId: "m1", assetId: "f1", startMs: 6500, endMs: 7700, fadeMs: 600 },
    ]);
    expect(musicRuns(edit([]), sceneOf)).toEqual([]);
  });

  it("fades from full to nothing over the run's last stretch", () => {
    const run = { endMs: 5000, fadeMs: 1000 };
    expect(musicFadeGain(run, 3000)).toBe(1);
    expect(musicFadeGain(run, 4000)).toBe(1);
    expect(musicFadeGain(run, 4500)).toBe(0.5);
    expect(musicFadeGain(run, 5000)).toBe(0);
  });
});
