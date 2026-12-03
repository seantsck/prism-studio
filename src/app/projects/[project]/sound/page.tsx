import { ProjectEpisodePage } from "@/components/episode-pages";
import { SoundView } from "@/components/views/sound-view";

/** Step 7 of the sidebar: the sound of every shot of an episode (docs/sound.md). */
export default function Page(props: {
  params: Promise<{ project: string }>;
  searchParams: Promise<{ ep?: string }>;
}) {
  return (
    <ProjectEpisodePage
      {...props}
      subPath="/sound"
      render={(data, episode) => <SoundView data={data} episode={episode} />}
    />
  );
}
