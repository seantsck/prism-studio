import { ProjectEpisodePage } from "@/components/episode-pages";
import { ShotsView } from "@/components/views/shots-view";

/** Step 4 of the sidebar: the Shots of an episode and a picture of each (the same page as the episode's Shots tab). */
export default function Page(props: {
  params: Promise<{ project: string }>;
  searchParams: Promise<{ ep?: string }>;
}) {
  return (
    <ProjectEpisodePage
      {...props}
      subPath="/shots"
      render={(data, episode) => <ShotsView data={data} episode={episode} />}
    />
  );
}
