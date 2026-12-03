import { ProjectEpisodePage } from "@/components/episode-pages";
import { FilmView } from "@/components/views/film-view";

/** Step 6 of the sidebar: a clip of every shot of an episode (docs/film-every-shot.md). */
export default function Page(props: {
  params: Promise<{ project: string }>;
  searchParams: Promise<{ ep?: string }>;
}) {
  return (
    <ProjectEpisodePage
      {...props}
      subPath="/film"
      render={(data, episode) => <FilmView data={data} episode={episode} />}
    />
  );
}
