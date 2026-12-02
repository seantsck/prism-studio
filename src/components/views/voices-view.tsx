import { AllVoicesPanel } from "@/components/shots/all-voices-panel";
import { PageHeader, Panel } from "@/components/ui";
import type { Episode, ProjectData } from "@/domain/schemas";
import { autoUseVoices, episodeVoicesStateOrNull } from "@/server/episode-voices";

/** VOICES (docs/voices.md): a voice for every speaker of the episode, and every line recorded in it. */
export async function VoicesView({ data: loaded, episode }: { data: ProjectData; episode: Episode }) {
  // a kept voice becomes its speaker's voice, and a finished recording its line's chosen take
  const data = await autoUseVoices(loaded);
  const voices = await episodeVoicesStateOrNull(data, episode);
  const slug = data.project.slug;
  const recorded = voices ? voices.lines.filter((l) => l.take).length : 0;
  return (
    <div>
      <PageHeader
        title={`Voices — ${episode.title}`}
        subtitle={
          voices
            ? `${voices.speakers.length} speaker${voices.speakers.length === 1 ? "" : "s"} · ${recorded} of ${voices.lines.length} lines recorded`
            : undefined
        }
      />
      <div className="space-y-6 p-6">
        {!voices ? (
          <Panel title="Voices for every line">
            <p className="text-[12.5px] text-warn" data-testid="all-voices-error">
              Voices could not be shown right now. Reload the page to try again.
            </p>
          </Panel>
        ) : voices.lines.length === 0 ? (
          <Panel title="Voices for every line">
            <p className="text-[12.5px] text-muted" data-testid="all-voices-empty">
              This episode has no spoken lines in its shots yet. Plan the shots first: each line is recorded
              once it belongs to a shot.
            </p>
          </Panel>
        ) : (
          <Panel title="Voices for every line">
            <div id="all-voices" className="scroll-mt-4">
              <AllVoicesPanel slug={slug} episodeId={episode.id} {...voices} />
            </div>
          </Panel>
        )}
      </div>
    </div>
  );
}
