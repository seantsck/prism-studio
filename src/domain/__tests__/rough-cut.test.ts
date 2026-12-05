import { describe, expect, it } from "vitest";
import { buildSeedProject } from "@/data/seed";
import { buildAnimaticTimeline, offScreenLines } from "../animatic";

/** The rough cut (docs/rough-cut.md): the shot's picture with its lines, and lines whose speaker is not in the shot. */
describe("the rough cut", () => {
  it("shows a shot's chosen picture, not its storyboard frame, and counts it as approved", () => {
    const data = buildSeedProject();
    const episode = data.episodes[0]!;
    const before = buildAnimaticTimeline(data, episode.id);
    const shot = data.shots.find((s) => s.episodeId === episode.id)!;
    const asset = data.assets.find((a) => a.type === "image")!;
    data.productionFrames = [
      ...(data.productionFrames ?? []),
      {
        id: "00000000-0000-4000-9000-00000000f001",
        projectId: data.project.id,
        shotId: shot.id,
        version: 1,
        assetId: asset.id,
        parts: {},
      } as never,
    ];
    data.productionFrameSelections = [
      ...(data.productionFrameSelections ?? []).filter((x) => x.shotId !== shot.id),
      { shotId: shot.id, productionFrameId: "00000000-0000-4000-9000-00000000f001" } as never,
    ];
    const after = buildAnimaticTimeline(data, episode.id);
    const clip = after.clips.find((c) => c.shotId === shot.id)!;
    expect(clip.frame).toMatchObject({ kind: "picture", assetId: asset.id, approved: true });
    // the timing is the same: only what is shown changed
    expect(after.totalMs).toBe(before.totalMs);
    const other = after.clips.find((c) => c.shotId !== shot.id && c.frame);
    if (other) expect(other.frame!.kind).toBe("storyboard");
  });

  it("names the shots where someone speaks who is not in the shot", () => {
    const data = buildSeedProject();
    const episode = data.episodes[0]!;
    expect(offScreenLines(data, episode.id)).toEqual([]);
    // take the speaker of a spoken line out of its shot
    const shot = data.shots.find(
      (s) =>
        s.episodeId === episode.id &&
        s.audio.dialogueLineIds.some((id) => data.dialogueLines.find((l) => l.id === id)?.characterId),
    )!;
    const line = data.dialogueLines.find((l) => shot.audio.dialogueLineIds.includes(l.id) && l.characterId)!;
    shot.characters = shot.characters.filter((c) => c.characterId !== line.characterId);
    const name = data.characters.find((c) => c.id === line.characterId)!.name;
    expect(offScreenLines(data, episode.id)).toEqual([
      { shotId: shot.id, shotCode: shot.shotCode, speakers: [name] },
    ]);
    const clip = buildAnimaticTimeline(data, episode.id).clips.find((c) => c.shotId === shot.id)!;
    expect(clip.offScreenSpeakers).toEqual([name]);
  });
});
