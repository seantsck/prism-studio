import Link from "next/link";
import { BackgroundsPanel } from "@/components/shots/backgrounds-panel";
import { MusicPanel } from "@/components/shots/music-panel";
import { SoundsPanel } from "@/components/shots/sounds-panel";
import { PageHeader, Panel } from "@/components/ui";
import type { Episode, ProjectData } from "@/domain/schemas";
import { episodeBackgroundStateOrNull } from "@/server/episode-background";
import { autoUseShotClips } from "@/server/episode-clips";
import { episodeMusicStateOrNull } from "@/server/episode-music";
import { episodeSoundsStateOrNull } from "@/server/episode-sounds";

/**
 * SOUND & MUSIC (docs/sound.md, docs/music.md): each scene's looping background, each filmed shot's effects and each
 * scene's music, laid under them in the episode edit.
 */
export async function SoundView({ data: loaded, episode }: { data: ProjectData; episode: Episode }) {
  // a finished clip becomes its shot's clip first: a sound is made at its clip's length
  const data = await autoUseShotClips(loaded, episode.id);
  const slug = data.project.slug;
  const shots = data.shots.filter((s) => s.episodeId === episode.id);
  const sounds = shots.length ? await episodeSoundsStateOrNull(data, episode) : null;
  const music = shots.length ? await episodeMusicStateOrNull(data, episode) : null;
  const backgrounds = shots.length ? await episodeBackgroundStateOrNull(data, episode) : null;
  const all = sounds ? sounds.scenes.flatMap((s) => s.shots) : [];
  const done = all.filter((s) => s.sound?.fits).length;
  return (
    <div>
      <PageHeader
        title={`Sound & music — ${episode.title}`}
        subtitle={sounds ? `${done} of ${all.length} shots have their sound` : undefined}
      />
      <div className="space-y-6 p-6">
        {shots.length ? (
          <Panel title="Background for each scene">
            {backgrounds ? (
              <div id="backgrounds" className="scroll-mt-4">
                <BackgroundsPanel slug={slug} episodeId={episode.id} {...backgrounds} />
              </div>
            ) : (
              <p className="text-[12.5px] text-warn" data-testid="backgrounds-unreadable">
                Scene backgrounds could not be shown right now. If this site has just been updated, it needs a
                one-time database update (migration 0076) first; otherwise reload the page to try again.
              </p>
            )}
          </Panel>
        ) : null}
        {shots.length === 0 ? (
          <Panel title="Effects for every shot">
            <p className="text-[12.5px] text-muted" data-testid="sound-no-shots">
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
        ) : !sounds ? (
          <Panel title="Effects for every shot">
            <p className="text-[12.5px] text-warn" data-testid="sound-unavailable">
              Sound could not be shown right now. If this site has just been updated, it needs a one-time
              database update (migration 0074) first; otherwise reload the page to try again.
            </p>
          </Panel>
        ) : (
          <Panel title="Effects for every shot">
            <div id="sounds" className="scroll-mt-4">
              <SoundsPanel slug={slug} episodeId={episode.id} episodeSlug={episode.slug} {...sounds} />
            </div>
          </Panel>
        )}
        {shots.length ? (
          <Panel title="Music for each scene">
            {music ? (
              <div id="music" className="scroll-mt-4">
                <MusicPanel slug={slug} episodeId={episode.id} {...music} />
              </div>
            ) : (
              <p className="text-[12.5px] text-warn" data-testid="music-unreadable">
                Music could not be shown right now. If this site has just been updated, it needs a one-time
                database update (migration 0075) first; otherwise reload the page to try again.
              </p>
            )}
          </Panel>
        ) : null}
        {sounds && done > 0 ? (
          <p className="text-[12.5px] text-muted" data-testid="sound-edit-link">
            The backgrounds, effects and music play under the clips, below the recorded lines, in{" "}
            <Link className="text-accent hover:underline" href={`/projects/${slug}/edit?ep=${episode.slug}`}>
              Edit &amp; render
            </Link>
            .
          </p>
        ) : null}
      </div>
    </div>
  );
}
