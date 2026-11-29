import Link from "next/link";
import { Badge, Panel } from "@/components/ui";
import { ZoomImage } from "@/components/zoom-image";

/**
 * Under the Visual Bible of a Character played by an Actor: the Actor's canonical reference views, locked (they are
 * changed on the Actor's own page, never here). The Character's own views are made from them, each redrawn in its own
 * style; its own set starts blank.
 */
export function ActorReferences({
  name,
  actor,
  views,
  title,
}: {
  /** the section's title (numbered by the page) */
  title?: string;
  name: string;
  actor: { name: string; href: string };
  /** each of the six views, with the Actor's picture (null: the Actor has not made it) */
  views: Array<{ view: string; label: string; url: string | null }>;
}) {
  const made = views.filter((v) => v.url).length;
  return (
    <Panel
      title={title ?? `${actor.name}'s references`}
      className="xl:col-span-2"
      actions={<Badge tone="pass">Locked</Badge>}
    >
      <div className="space-y-3 text-[12.5px]" data-testid="actor-references">
        <ul className="flex flex-wrap gap-2">
          {views.map((v) => (
            <li
              key={v.view}
              className="flex w-24 flex-col gap-1"
              data-testid="actor-reference"
              data-view={v.view}
              data-state={v.url ? "made" : "missing"}
            >
              <div className="flex h-28 items-center justify-center overflow-hidden rounded-[3px] border border-line2 bg-[#1b1b1e]">
                {v.url ? (
                  <ZoomImage
                    src={v.url}
                    alt={`${actor.name}: ${v.label}`}
                    wrapperClassName="block h-full w-full"
                    className="h-full w-full object-contain"
                    caption={`${actor.name}: ${v.label}`}
                  />
                ) : (
                  <span className="px-1 text-center text-[10.5px] text-muted">Not made</span>
                )}
              </div>
              <span className="truncate text-[11px] text-muted">{v.label}</span>
            </li>
          ))}
        </ul>
        <p className="max-w-[80ch] text-muted">
          {made
            ? `${name}'s own views are made from these: each one redraws ${actor.name}'s matching view in ${name}'s style. They stay as they are; change them on `
            : `${actor.name} has no reference views yet, so ${name}'s views are made from ${actor.name}'s photos. Make them on `}
          <Link href={actor.href} className="text-accent hover:underline" data-testid="actor-references-link">
            {actor.name}&apos;s page
          </Link>
          .
        </p>
      </div>
    </Panel>
  );
}
