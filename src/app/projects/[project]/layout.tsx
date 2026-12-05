import Link from "next/link";
import { PrismLogo } from "@/components/prism-logo";
import { notFound } from "next/navigation";
import { MoreTools, NavLink } from "@/components/nav";
import { UserMenu } from "@/components/user-menu";
import { getCurrentUser } from "@/server/auth";
import { loadProjectCached } from "@/server/repo";
import { purgeExpiredTrash } from "@/server/trash";

export const dynamic = "force-dynamic";

/**
 * The project's steps, numbered in the order an episode is made (each still usable in any order): the Next step guide
 * on top says which one is next, then every specialist page under "More tools". The Home page says what each needs.
 */
const AREAS = [
  {
    title: "1 · Story",
    items: [
      ["/start", "Start from a prompt"],
      ["/episodes", "Episodes"],
      ["/script", "Script"],
      ["/bible", "Bible"],
      ["/cover", "Cover art"],
    ],
  },
  {
    title: "2 · Cast",
    items: [
      ["/characters", "Characters"],
      ["/looks", "Looks"],
    ],
  },
  { title: "3 · Places", items: [["/locations", "Locations"]] },
  { title: "4 · Shots", items: [["/shots", "Shots & pictures"]] },
  { title: "5 · Voices", items: [["/voices", "Voices"]] },
  {
    title: "6 · Film",
    items: [
      // the rough cut (pictures + recorded lines at their filmed lengths) is watched before anything is filmed
      ["/animatic", "Rough cut"],
      ["/film", "Clips"],
    ],
  },
  { title: "7 · Sound", items: [["/sound", "Sound & music"]] },
  {
    title: "8 · Watch",
    items: [
      ["/storyboard", "Storyboard"],
      ["/sequence", "Sequence"],
      ["/edit", "Edit & render"],
    ],
  },
] as const;

const LIBRARY_AREAS = [
  {
    title: "Your library",
    items: [
      // the library's people are Actors: their photos and views; in a project they play Characters
      ["/characters", "Actors"],
      ["/looks", "Looks"],
      ["/locations", "Locations"],
      ["/studio", "Reference Studio"],
    ],
  },
] as const;

const MORE = [
  ["/story", "Import Story"],
  ["/studio", "Reference Studio"],
  ["/checklist", "Production checklist"],
  ["/breakdown", "Breakdown"],
  ["/perform", "Perform"],
  ["/generations", "Generations"],
  ["/qa", "Shot QA"],
  ["/candidates", "Experiments"],
  ["/models", "Models"],
  ["/assets", "Assets"],
  ["/agents", "Local agents"],
] as const;

export default async function ProjectLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ project: string }>;
}) {
  const { project: slug } = await params;
  const [data, user] = await Promise.all([loadProjectCached(slug), getCurrentUser()]);
  if (!data) notFound();
  const base = `/projects/${slug}`;
  // anything 30 days in the Trash is deleted for good when the project is opened (in the owner's own request)
  const purged = await purgeExpiredTrash(data);
  const trashed =
    (data.trashedAssets?.length ?? 0) +
    (data.trashedCharacters?.length ?? 0) +
    (data.trashedLocations?.length ?? 0) -
    purged;

  // the account's library (Characters and Locations made on their own) is not a story: no story, shots or tools
  const isLibrary = data.project.purpose === "library";
  const nav = isLibrary ? LIBRARY_AREAS : AREAS;

  return (
    <div className="flex min-h-screen">
      <aside className="glass sticky top-0 flex h-screen w-56 shrink-0 flex-col border-y-0 border-l-0">
        <Link href="/" className="px-4 pb-2 pt-4">
          <PrismLogo />
        </Link>
        <div className="border-b border-line/60 px-4 pb-3 pt-1">
          <div className="truncate text-[13px] font-medium" title={data.project.title}>
            {data.project.title}
          </div>
          <div className="mt-0.5 text-[11px] text-muted">
            {isLibrary
              ? "Not part of any project"
              : `${data.project.projectType} · ${data.project.defaultLanguage}`}
          </div>
        </div>
        <nav className="flex-1 space-y-0.5 overflow-y-auto p-2">
          {isLibrary ? (
            <NavLink href="/" exact>
              All projects
            </NavLink>
          ) : (
            <>
              <NavLink href={base} exact>
                Home
              </NavLink>
              <NavLink href={`${base}/prepare`}>Next step</NavLink>
            </>
          )}
          {nav.map((area) => (
            <div key={area.title} className="pt-2">
              <div className="px-2.5 pb-0.5 text-[11px] text-faint">{area.title}</div>
              {area.items.map(([href, label]) => (
                <NavLink key={label} href={`${base}${href}`}>
                  {label}
                </NavLink>
              ))}
            </div>
          ))}
          {isLibrary ? null : <MoreTools base={base} items={MORE} />}
          <div className="pt-2">
            <NavLink href={`${base}/trash`}>
              Trash{trashed ? <span className="ml-1 text-faint">({trashed})</span> : null}
            </NavLink>
          </div>
        </nav>
        <div className="border-t border-line px-4 py-2">{user ? <UserMenu user={user} /> : null}</div>
      </aside>
      <main className="min-w-0 flex-1">{children}</main>
    </div>
  );
}
