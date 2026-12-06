import Link from "next/link";
import { ClipsPanel } from "@/components/shots/clips-panel";
import { LipSyncPanel } from "@/components/shots/lipsync-panel";
import { SplitShotsPanel } from "@/components/shots/split-shots-panel";
import { StoryLengthsPanel } from "@/components/shots/story-lengths-panel";
import { PageHeader, Panel } from "@/components/ui";
import type { Episode, ProjectData } from "@/domain/schemas";
import { autoUseShotClips, episodeClipsStateOrNull } from "@/server/episode-clips";
import { autoUseVoices } from "@/server/episode-voices";
import { lipSyncStateOrNull } from "@/server/lipsync";
import { shotSplitsStateOrNull } from "@/server/shot-splits";
import { storyLengthsStateOrNull } from "@/server/story-lengths";

/** FILM (docs/film-every-shot.md): approve the shots of an episode, then film each shot's picture as its clip. */
export async function FilmView({ data: loaded, episode }: { data: ProjectData; episode: Episode }) {
  // a finished recording becomes its line's chosen take, and a finished clip its shot's clip, before the page is drawn
  const data = await autoUseShotClips(await autoUseVoices(loaded), episode.id);
  const slug = data.project.slug;
  const shots = data.shots.filter((s) => s.episodeId === episode.id);
  const clips = shots.length ? await episodeClipsStateOrNull(data, episode) : null;
  const lengths = shots.length ? storyLengthsStateOrNull(data, episode) : null;
  const splits = shots.length ? await shotSplitsStateOrNull(data, episode) : null;
  const lipSync = shots.length ? lipSyncStateOrNull(data, episode) : null;
  const all = clips ? clips.scenes.flatMap((s) => s.shots) : [];
  const filmed = all.filter((s) => s.clip && !s.clip.outOfDate).length;
  return (
    <div>
      <PageHeader
        title={`Film — ${episode.title}`}
        subtitle={clips ? `${filmed} of ${all.length} shots filmed` : undefined}
      />
      <div className="space-y-6 p-6">
        {shots.length === 0 ? (
          <Panel title="Clips for every shot">
            <p className="text-[12.5px] text-muted" data-testid="film-no-shots">
              This episode has no shots yet. Plan them first in{" "}
              <Link
                className="text-accent hover:underline"
                href={`/projects/${slug}/shots?ep=${episode.slug}`}
              >
                Shots &amp; pictures
              </Link>
              .
            </p>
          </Panel>
        ) : !clips ? (
          <Panel title="Clips for every shot">
            <p className="text-[12.5px] text-warn" data-testid="film-unavailable">
              Clips could not be shown right now. Reload the page to try again.
            </p>
          </Panel>
        ) : (
          <>
            {lengths ? (
              <Panel title="Shot lengths from the story">
                <div id="lengths" className="scroll-mt-4">
                  <StoryLengthsPanel slug={slug} episodeId={episode.id} {...lengths} />
                </div>
              </Panel>
            ) : null}
            {splits ? (
              <Panel title="Split long shots">
                <div id="split" className="scroll-mt-4">
                  <SplitShotsPanel slug={slug} episodeId={episode.id} {...splits} />
                </div>
              </Panel>
            ) : null}
            <Panel title="Clips for every shot">
              <div id="clips" className="scroll-mt-4">
                <ClipsPanel slug={slug} episodeId={episode.id} episodeSlug={episode.slug} {...clips} />
              </div>
            </Panel>
            {lipSync ? (
              <Panel title="Lip sync on finished clips">
                <div id="lipsync" className="scroll-mt-4">
                  <LipSyncPanel slug={slug} episodeId={episode.id} {...lipSync} />
                </div>
              </Panel>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
