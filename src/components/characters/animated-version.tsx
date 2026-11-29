import Link from "next/link";
import { ActionForm } from "@/components/action-form";
import { Button, Panel } from "@/components/ui";
import { ZoomImage } from "@/components/zoom-image";
import { MAX_ART_STYLE_CHARS } from "@/domain/generation/subject-image";
import type { Character } from "@/domain/schemas";
import { bringInViews, createAnimatedCharacter, setArtStyle } from "@/server/animated-character-actions";

/**
 * On an animated Character's page: the style it is drawn in, whose likeness it has, and (when it was made from a
 * Character of the story) the button that brings in that Character's views it does not have yet.
 */
export function AnimatedVersion({
  slug,
  character,
  likenessFrom,
  played = false,
}: {
  slug: string;
  character: Character;
  /** played by an Actor: the style it is drawn in is always shown, so it can be set */
  played?: boolean;
  /** the Character an animated one was made from, and how many of its views this one has not borrowed yet */
  likenessFrom: { id: string; name: string; newViews: number } | null;
}) {
  const style = (character.artStyle ?? "").trim();
  if (!style && !likenessFrom && !played) return null;
  return (
    <Panel title={played && !likenessFrom ? "Art style" : "Animated character"} className="xl:col-span-2">
      <div className="space-y-2 text-[12.5px]" data-testid="animated-character">
        <p className="text-muted">
          {style ? (
            <>
              {character.name} is drawn as{" "}
              <span className="text-fg" data-testid="animated-style">
                {style}
              </span>
            </>
          ) : (
            <>
              {character.name} is drawn as photographs
              {played ? " (write a style, such as Slam Dunk style, to draw them as an illustration)" : ""}
            </>
          )}
          {likenessFrom ? (
            <>
              , made from{" "}
              <Link
                href={`/projects/${slug}/characters/${likenessFrom.id}`}
                className="text-accent hover:underline"
                data-testid="animated-likeness"
              >
                {likenessFrom.name}
              </Link>
              &apos;s references
            </>
          ) : null}
          . Changing the style changes new pictures only.
        </p>
        <ActionForm action={setArtStyle} className="flex flex-wrap items-center gap-2">
          <input type="hidden" name="projectSlug" value={slug} />
          <input type="hidden" name="characterId" value={character.id} />
          <input
            name="style"
            defaultValue={style}
            maxLength={MAX_ART_STYLE_CHARS}
            placeholder="anime, 3D animated film, soft watercolour…"
            aria-label="Art style"
            className="min-w-[16rem] flex-1"
            data-testid="animated-style-input"
          />
          <Button type="submit" size="sm" data-testid="animated-style-save">
            Save style
          </Button>
        </ActionForm>
        {likenessFrom && likenessFrom.newViews > 0 ? (
          <ActionForm action={bringInViews} className="flex flex-wrap items-center gap-2">
            <input type="hidden" name="projectSlug" value={slug} />
            <input type="hidden" name="characterId" value={character.id} />
            <Button type="submit" size="sm" data-testid="animated-bring-views">
              Bring in {likenessFrom.name}&apos;s {likenessFrom.newViews === 1 ? "view" : "views"} (
              {likenessFrom.newViews})
            </Button>
            <span className="text-muted">so each view here is made by redrawing the matching one. Free.</span>
          </ActionForm>
        ) : null}
      </div>
    </Panel>
  );
}

/**
 * Under a Character's Visual Bible: its canonical reference views, and a new Character made from them (an animated
 * version, or the same person drawn another way). The new Character borrows these views, so each of its own views is
 * made by redrawing the matching one; this Character and its pictures stay as they are.
 */
export function NewFromReferences({
  slug,
  character,
  views,
}: {
  slug: string;
  character: Character;
  views: Array<{ view: string; label: string; assetId: string; url: string | null }>;
}) {
  return (
    <Panel title="New character from these references" className="xl:col-span-2">
      <div className="space-y-3 text-[12.5px]" data-testid="animated-version">
        {views.length ? (
          <ul className="flex flex-wrap gap-2" data-testid="canonical-views">
            {views.map((v) => (
              <li
                key={v.view}
                className="flex w-24 flex-col gap-1"
                data-testid="canonical-view"
                data-view={v.view}
              >
                <div className="h-28 overflow-hidden rounded-[3px] border border-line2 bg-[#1b1b1e]">
                  {v.url ? (
                    <ZoomImage
                      src={v.url}
                      alt={`${character.name}: ${v.label}`}
                      wrapperClassName="block h-full w-full"
                      className="h-full w-full object-contain"
                      caption={`${character.name}: ${v.label}`}
                    />
                  ) : null}
                </div>
                <span className="truncate text-[11px] text-muted">{v.label}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <p className="max-w-[80ch] text-muted">
          {views.length
            ? `A new character drawn in the style you write. Each of its views is made by redrawing the matching view above, so it keeps ${character.name}'s face, pose and framing.`
            : `${character.name} has no reference views in their set yet, so a new character is made from ${character.name}'s photos instead. Make the views above first to redraw them view by view.`}{" "}
          {character.name} and their pictures stay as they are. Making it costs nothing; its pictures are made
          on its page, priced first as always. Use photos only of people who agreed to it.
        </p>
        <ActionForm action={createAnimatedCharacter} className="flex flex-wrap items-center gap-2">
          <input type="hidden" name="projectSlug" value={slug} />
          <input type="hidden" name="characterId" value={character.id} />
          <input
            name="style"
            required
            maxLength={MAX_ART_STYLE_CHARS}
            placeholder="anime, 90s basketball anime, 3D animated film, soft watercolour…"
            aria-label="Art style"
            className="min-w-[16rem] flex-1"
            data-testid="animated-version-style"
          />
          <Button type="submit" size="sm" variant="primary" data-testid="animated-version-create">
            Create new character
          </Button>
        </ActionForm>
      </div>
    </Panel>
  );
}
