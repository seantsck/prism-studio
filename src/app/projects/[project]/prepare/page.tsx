import { ProjectEpisodePage } from "@/components/episode-pages";
import { PrepView } from "@/components/episode-prep/prep-view";

export default function Page(props: {
  params: Promise<{ project: string }>;
  searchParams: Promise<{ ep?: string }>;
}) {
  return (
    <ProjectEpisodePage
      {...props}
      subPath="/prepare"
      render={(data, episode) => <PrepView data={data} episode={episode} />}
    />
  );
}
