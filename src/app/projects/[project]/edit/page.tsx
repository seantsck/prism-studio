import { ProjectEpisodePage } from "@/components/episode-pages";
import { EpisodeEditView } from "@/components/views/episode-edit-view";
import { loadEpisodeEditPage } from "@/server/episode-edit-page";

/**
 * Step 7 of the sidebar, Edit & render: the episode's edit (its clips in order, every recorded line placed under them)
 * and its render into one video. The same page as the episode's Edit tab.
 */
export default function Page(props: {
  params: Promise<{ project: string }>;
  searchParams: Promise<{ ep?: string }>;
}) {
  return (
    <ProjectEpisodePage
      {...props}
      subPath="/edit"
      render={async (data, episode) => (
        <EpisodeEditView data={data} episode={episode} page={await loadEpisodeEditPage(data, episode.id)} />
      )}
    />
  );
}
