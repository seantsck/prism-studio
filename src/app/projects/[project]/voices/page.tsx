import { ProjectEpisodePage } from "@/components/episode-pages";
import { VoicesView } from "@/components/views/voices-view";

export default function Page(props: {
  params: Promise<{ project: string }>;
  searchParams: Promise<{ ep?: string }>;
}) {
  return (
    <ProjectEpisodePage
      {...props}
      subPath="/voices"
      render={(data, episode) => <VoicesView data={data} episode={episode} />}
    />
  );
}
