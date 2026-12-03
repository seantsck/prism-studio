import { describe, expect, it } from "vitest";
import type { EditItem, EpisodeEdit } from "../model";
import {
  BACKGROUND_FADE_MS,
  MUSIC_FADE_MS,
  backgroundCopies,
  backgroundRuns,
  musicFadeGain,
  musicRuns,
} from "../music";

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

  it("scenes next to each other that share one piece are ONE run: no restart at their cut, one fade", () => {
    // A A B A C, where A, B and C all play m1: the whole edit is one run
    const shared = musicRuns(
      edit([
        { sceneId: "A", attemptId: "m1", assetId: "f1" },
        { sceneId: "B", attemptId: "m1", assetId: "f1" },
        { sceneId: "C", attemptId: "m1", assetId: "f1" },
      ]),
      sceneOf,
    );
    expect(shared).toEqual([
      { sceneId: "A", attemptId: "m1", assetId: "f1", startMs: 0, endMs: 11700, fadeMs: MUSIC_FADE_MS },
    ]);
    // C plays another piece: the run of m1 ends where C starts
    const split = musicRuns(
      edit([
        { sceneId: "A", attemptId: "m1", assetId: "f1" },
        { sceneId: "B", attemptId: "m1", assetId: "f1" },
        { sceneId: "C", attemptId: "m2", assetId: "f2" },
      ]),
      sceneOf,
    );
    expect(split.map((r) => [r.attemptId, r.startMs, r.endMs])).toEqual([
      ["m1", 0, 7700],
      ["m2", 7700, 11700],
    ]);
  });
});

describe("background runs", () => {
  const withBackground = (ambience: EpisodeEdit["ambience"]): EpisodeEdit => ({ ...edit([]), ambience });

  it("one run per stretch of a scene, never carried into the next scene even if it were the same file", () => {
    const runs = backgroundRuns(
      withBackground([
        { sceneId: "A", attemptId: "b1", assetId: "g1", durationMs: 2000 },
        { sceneId: "C", attemptId: "b3", assetId: "g3", durationMs: 30000 },
      ]),
      sceneOf,
    );
    expect(runs.map((r) => [r.sceneId, r.startMs, r.endMs, r.pieceMs])).toEqual([
      ["A", 0, 5000, 2000],
      ["A", 6500, 7700, 2000],
      ["C", 7700, 11700, 30000],
    ]);
  });

  it("repeats the piece end to end to fill the run; only the last copy is cut and fades", () => {
    const [a] = backgroundRuns(
      withBackground([{ sceneId: "A", attemptId: "b1", assetId: "g1", durationMs: 2000 }]),
      sceneOf,
    );
    expect(backgroundCopies(a!)).toEqual([
      { startMs: 0, endMs: 2000, fadeMs: 0 },
      { startMs: 2000, endMs: 4000, fadeMs: 0 },
      { startMs: 4000, endMs: 5000, fadeMs: BACKGROUND_FADE_MS },
    ]);
    // a piece longer than its run plays once, cut at the run's end
    expect(
      backgroundCopies({ ...a!, startMs: 0, endMs: 1000, pieceMs: 30000, fadeMs: BACKGROUND_FADE_MS }),
    ).toEqual([{ startMs: 0, endMs: 1000, fadeMs: BACKGROUND_FADE_MS }]);
  });
});
