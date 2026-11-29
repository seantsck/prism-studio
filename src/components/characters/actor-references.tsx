import Link from "next/link";
import { ActionForm } from "@/components/action-form";
import { Badge, Button, Panel } from "@/components/ui";
import { ZoomImage } from "@/components/zoom-image";
import { handBackToActor } from "@/server/actor-actions";

/**
 * Under the Visual Bible of a Character played by an Actor: the Actor's canonical reference views, locked (they are
 * changed on the Actor's own page, never here). The Character's own views are made from them, each redrawn in its own
 * style; its own set starts blank. Copies of the Actor's pictures still sitting in the Character's own set (added from
 * the library before) are handed back with one button.
 */
export function ActorReferences({
  slug,
  characterId,
  name,
  actor,
  views,
  handBack,
}: {
  slug: string;
  characterId: string;
  name: string;
  actor: { name: string; href: string };
  /** each of the six views, with the Actor's picture (null: the Actor has not made it) */
  views: Array<{ view: string; label: string; url: string | null }>;
  /** how many of the Actor's pictures sit in the Character's own set */
  handBack: number;
}) {
  const made = views.filter((v) => v.url).length;
  return (
    <Panel
      title={`${actor.name}'s references`}
      className="xl:col-span-2"
      actions={<Badge tone="pass">Locked</Badge>}
    >
      <div className="space-y-3 text-[12.5px]" data-testid="actor-references">
        {handBack > 0 ? (
          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-[3px] border border-accent/50 bg-accent/5 p-3"
            data-testid="actor-hand-back"
          >
            <p className="max-w-[70ch]">
              <span className="font-medium">
                {name}&apos;s own set still holds {handBack === 1 ? "a copy" : `${handBack} copies`} of{" "}
                {actor.name}&apos;s pictures.
              </span>{" "}
              Move {handBack === 1 ? "it" : "them"} here, as {actor.name}&apos;s references, so {name}&apos;s
              own views below are blank and ready to make in {name}&apos;s style. Nothing is deleted.
            </p>
            <ActionForm action={handBackToActor}>
              <input type="hidden" name="projectSlug" value={slug} />
              <input type="hidden" name="characterId" value={characterId} />
              <Button type="submit" size="sm" variant="primary" data-testid="actor-hand-back-go">
                Move to {actor.name}&apos;s references
              </Button>
            </ActionForm>
          </div>
        ) : null}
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
