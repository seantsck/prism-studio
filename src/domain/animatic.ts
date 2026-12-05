import { buildShotContext, shotOrder } from "./context";
import { storyboardFreshness, type StoryboardFreshnessStatus } from "./fingerprint";
import { selectedProductionFrameFreshness } from "./production-frame";
import type { ProjectData, Shot, Waveform } from "./schemas";
import { timelineFromContext, type TimelineSegment } from "./timeline";

export interface AnimaticAudioCue {
  lineId: string;
  speaker: string;
  text: string;
  takeId: string;
  takeNumber: number;
  audioAssetId: string | null;
  waveform: Waveform | null;
  /** Absolute offset in the episode timeline. */
  startMs: number;
  durationMs: number;
}

export interface AnimaticClip {
  shotId: string;
  shotCode: string;
  title: string;
  sceneId: string;
  sceneNumber: string;
  startMs: number;
  durationMs: number;
  durationSource: "manual" | "performance" | "manual_fallback" | "unset";
  /**
   * What the clip shows: the Shot's chosen PICTURE (the Production Frame its clip will be filmed from) when it has one,
   * else its approved (or first) storyboard frame. A chosen picture counts as approved.
   */
  frame: {
    frameId: string;
    assetId: string | null;
    approved: boolean;
    version: number;
    kind: "picture" | "storyboard";
  } | null;
  /**
   * Lines that play while their speaker is not in the shot (the rough cut's warning: a voice with no face, or a cut
   * to the wrong person). Only principal speakers are checked; a role-named voice has no Character to look for.
   */
  offScreenSpeakers: string[];
  /** "stale" when the approved frame predates a change to the shot (see domain/fingerprint.ts). */
  frameFreshness: StoryboardFreshnessStatus;
  freshnessMessages: string[];
  cues: AnimaticAudioCue[];
  /** Labelled time map relative to the clip start: pre-roll, takes, pauses, reaction hold. */
  segments: TimelineSegment[];
  ambience: string;
  musicCue: string;
  status: Shot["status"];
}

export interface AnimaticScene {
  sceneId: string;
  sceneNumber: string;
  slugline: string;
  startMs: number;
  endMs: number;
}

export interface AnimaticTimeline {
  episodeId: string;
  clips: AnimaticClip[];
  scenes: AnimaticScene[];
  totalMs: number;
}

/** Sequential, ordered timeline built from approved frames, shot durations and selected performances. */
export function buildAnimaticTimeline(data: ProjectData, episodeId: string): AnimaticTimeline {
  const shots = data.shots.filter((s) => s.episodeId === episodeId).sort(shotOrder(data));
  let cursor = 0;
  const scenes: AnimaticScene[] = [];

  const clips = shots.map<AnimaticClip>((shot) => {
    const ctx = buildShotContext(data, shot.id);
    const timeline = timelineFromContext(ctx);
    const durationMs = Math.max(timeline.totalMs, 0);
    const picture = ctx.selectedProductionFrame;
    const board = ctx.approvedFrame ?? ctx.frames[0] ?? null;
    const freshness = picture
      ? selectedProductionFrameFreshness(ctx)
      : storyboardFreshness(ctx, ctx.approvedFrame);
    const inShot = new Set(shot.characters.map((c) => c.characterId));
    const offScreenSpeakers = [
      ...new Set(
        ctx.lines
          .filter((l) => l.line.characterId && !inShot.has(l.line.characterId))
          .map((l) => l.character?.name ?? l.line.speakerLabel),
      ),
    ];

    const cues: AnimaticAudioCue[] = [];
    for (const seg of timeline.segments) {
      if (seg.kind !== "dialogue" || !seg.lineId) continue;
      const line = ctx.lines.find((l) => l.line.id === seg.lineId);
      cues.push({
        lineId: seg.lineId,
        speaker: seg.speaker ?? "",
        text: seg.text ?? "",
        takeId: seg.takeId ?? "",
        takeNumber: seg.takeNumber ?? 0,
        audioAssetId: seg.audioAssetId ?? null,
        waveform: line?.selectedTake?.waveform ?? null,
        startMs: cursor + seg.startMs,
        durationMs: seg.endMs - seg.startMs,
      });
    }

    const clip: AnimaticClip = {
      shotId: shot.id,
      shotCode: shot.shotCode,
      title: shot.title,
      sceneId: shot.sceneId,
      sceneNumber: ctx.scene.sceneNumber,
      startMs: cursor,
      durationMs,
      durationSource: timeline.source,
      frame: picture
        ? {
            frameId: picture.id,
            assetId: picture.assetId,
            approved: true,
            version: picture.version,
            kind: "picture",
          }
        : board
          ? {
              frameId: board.id,
              assetId: board.assetId,
              approved: board.approved,
              version: board.version,
              kind: "storyboard",
            }
          : null,
      offScreenSpeakers,
      frameFreshness: freshness.status === "missing" ? "none" : freshness.status,
      freshnessMessages: freshness.messages,
      cues,
      segments: timeline.segments,
      ambience: shot.audio.ambience,
      musicCue: shot.audio.musicCue,
      status: shot.status,
    };

    const last = scenes[scenes.length - 1];
    if (last && last.sceneId === shot.sceneId) last.endMs = cursor + durationMs;
    else
      scenes.push({
        sceneId: shot.sceneId,
        sceneNumber: ctx.scene.sceneNumber,
        slugline: ctx.scene.slugline,
        startMs: cursor,
        endMs: cursor + durationMs,
      });
    cursor += durationMs;
    return clip;
  });
  return { episodeId, clips, scenes, totalMs: cursor };
}

export function clipAt(timeline: AnimaticTimeline, ms: number): AnimaticClip | null {
  return timeline.clips.find((c) => ms >= c.startMs && ms < c.startMs + c.durationMs) ?? null;
}

/**
 * The Shots of an Episode whose lines play while their speaker is not in the shot, cheaply (no timeline): a principal
 * speaker's line on a Shot that does not have that Character in it.
 */
export function offScreenLines(
  data: Pick<ProjectData, "shots" | "dialogueLines" | "characters" | "scenes">,
  episodeId: string,
): Array<{ shotId: string; shotCode: string; speakers: string[] }> {
  const lines = new Map(data.dialogueLines.map((l) => [l.id, l]));
  const names = new Map(data.characters.map((c) => [c.id, c.name]));
  return data.shots
    .filter((s) => s.episodeId === episodeId)
    .sort(shotOrder(data as ProjectData))
    .flatMap((shot) => {
      const inShot = new Set(shot.characters.map((c) => c.characterId));
      const speakers = [
        ...new Set(
          shot.audio.dialogueLineIds.flatMap((id) => {
            const l = lines.get(id);
            return l?.characterId && !inShot.has(l.characterId)
              ? [names.get(l.characterId) ?? l.speakerLabel]
              : [];
          }),
        ),
      ];
      return speakers.length ? [{ shotId: shot.id, shotCode: shot.shotCode, speakers }] : [];
    });
}
