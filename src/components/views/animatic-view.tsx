import Link from "next/link";
import { AnimaticPlayer, type ClipVM } from "@/components/animatic-player";
import { Badge, PageHeader } from "@/components/ui";
import { buildAnimaticTimeline } from "@/domain/animatic";
import { formatDuration } from "@/domain/duration";
import type { Episode, ProjectData } from "@/domain/schemas";
import { shotPath } from "@/lib/paths";
import { assetUrl } from "@/lib/utils";

export function AnimaticView({ data, episode }: { data: ProjectData; episode: Episode }) {
  const timeline = buildAnimaticTimeline(data, episode.id);
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const shots = new Map(data.shots.map((s) => [s.id, s]));

  const clips: ClipVM[] = timeline.clips.map((c) => {
    const shot = shots.get(c.shotId)!;
    const frameAsset = c.frame?.assetId ? assets.get(c.frame.assetId) : undefined;
    return {
      shotId: c.shotId,
      shotCode: c.shotCode,
      title: c.title,
      sceneId: c.sceneId,
      sceneNumber: c.sceneNumber,
      startMs: c.startMs,
      durationMs: c.durationMs,
      durationSource: c.durationSource,
      durationMode: shot.durationMode,
      hasDialogue: shot.audio.dialogueLineIds.length > 0,
      frameUrl: assetUrl(frameAsset),
      frameLabel: [shot.composition.shotSize, shot.composition.framing].filter(Boolean).join(" · "),
      frameApproved: c.frame?.approved ?? false,
      hasFrame: Boolean(c.frame),
      frameFreshness: c.frameFreshness,
      freshnessMessages: c.freshnessMessages,
      ambience: c.ambience,
      musicCue: c.musicCue,
      segments: c.segments.map((s) => ({
        kind: s.kind,
        label: s.label,
        startMs: s.startMs,
        endMs: s.endMs,
      })),
      cues: c.cues.map((cue) => ({
        lineId: cue.lineId,
        speaker: cue.speaker,
        text: cue.text,
        takeNumber: cue.takeNumber,
        startMs: cue.startMs,
        durationMs: cue.durationMs,
        audioUrl: cue.audioAssetId ? assetUrl(assets.get(cue.audioAssetId)) : null,
        waveform: cue.waveform,
      })),
    };
  });

  const unapproved = clips.filter((c) => !c.frameApproved).length;
  const stale = clips.filter((c) => c.frameFreshness === "stale").length;
  const pictures = timeline.clips.filter((c) => c.frame?.kind === "picture").length;
  const offScreen = timeline.clips.filter((c) => c.offScreenSpeakers.length > 0);
  const slug = data.project.slug;
  return (
    <div>
      <PageHeader
        title={`Rough cut — ${episode.title}`}
        subtitle={
          <>
            Each shot&apos;s picture with its recorded lines, at the length it will be filmed. Watch it before
            filming: the pacing you hear here is the pacing of the finished episode. Nothing is saved or
            charged; the finished assembly is the{" "}
            <Link
              href={`/projects/${slug}/episodes/${episode.slug}/edit`}
              className="text-accent hover:underline"
            >
              Episode Edit
            </Link>
            .
          </>
        }
        actions={
          <>
            <Badge tone="info">Runtime {formatDuration(timeline.totalMs)}</Badge>
            <Badge tone={unapproved ? "warn" : "pass"}>{unapproved} unapproved</Badge>
            {stale ? <Badge tone="warn">{stale} stale storyboard</Badge> : null}
          </>
        }
      />
      <div className="space-y-4 p-6">
        {clips.length > 0 ? (
          <div className="max-w-[90ch] space-y-1.5 text-[12.5px]" data-testid="rough-cut-notes">
            <p className="text-muted">
              {pictures} of {clips.length} shots show their picture
              {pictures < clips.length ? "; the rest show a storyboard frame or nothing yet" : ""}. When the
              pacing is right, approve the shots for filming on the{" "}
              <Link
                className="text-accent hover:underline"
                href={`/projects/${slug}/film?ep=${episode.slug}`}
              >
                Film
              </Link>{" "}
              page.
            </p>
            {offScreen.length ? (
              <div className="border border-warn/40 p-2" data-testid="rough-cut-offscreen">
                <p className="text-warn">
                  In {offScreen.length} shot{offScreen.length === 1 ? "" : "s"} someone speaks who is not in
                  the shot. That plays as a voice over the wrong picture: put the speaker in the shot, move
                  the line to a shot they are in, or keep it on purpose (a voice from off screen).
                </p>
                <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
                  {offScreen.map((c) => (
                    <li key={c.shotId} data-testid="rough-cut-offscreen-shot">
                      <Link
                        className="font-mono text-accent hover:underline"
                        href={shotPath(slug, episode.slug, c.shotId)}
                      >
                        {c.shotCode}
                      </Link>{" "}
                      <span className="text-muted">{c.offScreenSpeakers.join(", ")}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
        {clips.length === 0 ? (
          <div className="border border-dashed border-line2 p-6 text-center text-muted">
            No shots in this episode yet.
          </div>
        ) : (
          <AnimaticPlayer
            clips={clips}
            scenes={timeline.scenes}
            totalMs={timeline.totalMs}
            projectSlug={data.project.slug}
          />
        )}
      </div>
    </div>
  );
}
