import Link from "next/link";
import type { ReactNode } from "react";
import { PageHeader, Panel } from "@/components/ui";
import { episodePrep } from "@/domain/episode-prep";
import { coverPictureOfLocation } from "@/domain/generation/cover-art";
import { hasStoredImage } from "@/domain/generation/subject-image";
import type { Episode, ProjectData } from "@/domain/schemas";
import { canonicalRefOf } from "@/domain/visual-bible";
import { cn } from "@/lib/utils";
import { PrepForm } from "./prep-form";

/**
 * GET READY TO FILM, one Episode at a time: 1) its places become Locations and its speakers Characters (free, one
 * click), 2) what each still needs before shots can be made (pictures, outfits), 3) on to the breakdown and storyboard.
 */
export function PrepView({ data, episode }: { data: ProjectData; episode: Episode }) {
  const slug = data.project.slug;
  const base = `/projects/${slug}`;
  const { places, people } = episodePrep(data, episode);
  const scenes = data.scenes.filter((s) => s.episodeId === episode.id);
  const placed = scenes.filter((s) => s.locationId).length;
  const lines = data.dialogueLines.filter((l) => l.episodeId === episode.id);
  const linked = lines.filter((l) => l.characterId).length;

  // what this Episode uses, and what each still needs
  const locationIds = [...new Set(scenes.map((s) => s.locationId).filter((x): x is string => !!x))];
  const locations = locationIds
    .map((id) => data.locations.find((l) => l.id === id && !l.trashedAt))
    .filter((l): l is NonNullable<typeof l> => !!l)
    .map((l) => ({
      l,
      scenes: scenes.filter((s) => s.locationId === l.id).length,
      pictured: coverPictureOfLocation(data, l.id) !== null,
    }));
  const characterIds = [...new Set(lines.map((l) => l.characterId).filter((x): x is string => !!x))];
  const cast = characterIds
    .map((id) => data.characters.find((c) => c.id === id && !c.trashedAt))
    .filter((c): c is NonNullable<typeof c> => !!c)
    .map((c) => {
      const ref = canonicalRefOf(data, c.id);
      return {
        c,
        lines: lines.filter((l) => l.characterId === c.id).length,
        pictured: hasStoredImage(data.assets.find((a) => a.id === ref?.assetId)),
        looks: data.looks.filter(
          (k) => k.characterId === c.id && (!k.episodeId || k.episodeId === episode.id),
        ).length,
      };
    })
    .sort((a, b) => b.lines - a.lines);
  // set up: every scene has its place, and everyone with lines enough to be a character is one
  const setUp =
    scenes.length > 0 &&
    placed === scenes.length &&
    people.every((p) => p.current || p.suggestion.kind !== "new");
  const pictures = locations.every((x) => x.pictured) && cast.every((x) => x.pictured);
  const dressed = cast.every((x) => x.looks > 0);
  const shots = data.shots.filter((s) => s.episodeId === episode.id);
  const withShots = scenes.filter((s) => shots.some((x) => x.sceneId === s.id)).length;

  return (
    <div>
      <PageHeader
        title={`Get ready to film — ${episode.title}`}
        subtitle="Before shots are made: where each scene happens, who is in it, and what everyone looks like. One episode at a time."
      />
      <div className="space-y-4 p-6">
        <ol className="grid gap-2 text-[12.5px] md:grid-cols-4" data-testid="prep-steps">
          <StepChip
            n={1}
            done={setUp}
            label="Places and people"
            detail={`${placed}/${scenes.length} scenes placed · ${linked}/${lines.length} lines linked`}
          />
          <StepChip
            n={2}
            done={setUp && pictures}
            label="Their pictures"
            detail={`${locations.filter((x) => x.pictured).length + cast.filter((x) => x.pictured).length}/${locations.length + cast.length} have pictures`}
          />
          <StepChip
            n={3}
            done={setUp && dressed}
            label="Outfits (looks)"
            detail={`${cast.filter((x) => x.looks > 0).length}/${cast.length} characters dressed`}
          />
          <StepChip
            n={4}
            done={scenes.length > 0 && withShots === scenes.length}
            label="Shots"
            detail={`${withShots}/${scenes.length} scenes have shots${shots.length ? ` · ${shots.length} shot${shots.length === 1 ? "" : "s"}` : ""}`}
          />
        </ol>

        <Panel title="1 · Places and people">
          <PrepForm
            resetKey={`${places.map((p) => `${p.key}:${p.current?.id ?? ""}`).join("|")}#${people.map((p) => `${p.key}:${p.current?.id ?? ""}`).join("|")}`}
            slug={slug}
            episodeId={episode.id}
            places={places}
            people={people}
            locations={data.locations.filter((l) => !l.trashedAt).map((l) => ({ id: l.id, name: l.name }))}
            characters={data.characters.filter((c) => !c.trashedAt).map((c) => ({ id: c.id, name: c.name }))}
          />
        </Panel>

        <Panel title="2 · Pictures: every place and person drawn the same way in every shot">
          {locations.length + cast.length === 0 ? (
            <p className="text-[12.5px] text-muted">Set up the places and people first.</p>
          ) : (
            <>
              <p className="mb-2 text-[12.5px]">
                <Link
                  href={`${base}/locations#all-locations`}
                  className="font-medium text-accent hover:underline"
                  data-testid="prep-all-locations"
                >
                  Describe every location and make the pictures their scripts need, all at once
                </Link>
              </p>
              <p className="mb-2 text-[12.5px]">
                <Link
                  href={`${base}/characters`}
                  className="font-medium text-accent hover:underline"
                  data-testid="prep-all-characters"
                >
                  Settle the supporting cast, describe every character and make the views their parts need,
                  all at once
                </Link>
              </p>
              <ul className="space-y-1 text-[12.5px]" data-testid="prep-pictures">
                {locations.map(({ l, scenes: n, pictured }) => (
                  <Need
                    key={l.id}
                    done={pictured}
                    testId="prep-location"
                    what={l.name}
                    detail={`location · ${n} scene${n === 1 ? "" : "s"}`}
                    href={`${base}/locations?open=${l.id}#location-${l.id}`}
                    todo="Make its pictures"
                    doneText="Has pictures"
                  />
                ))}
                {cast.map(({ c, lines: n, pictured }) => (
                  <Need
                    key={c.id}
                    done={pictured}
                    testId="prep-character"
                    what={c.name}
                    detail={`character · ${n} line${n === 1 ? "" : "s"}`}
                    href={`${base}/characters/${c.id}`}
                    todo="Make their pictures"
                    doneText="Has pictures"
                  />
                ))}
              </ul>
            </>
          )}
        </Panel>

        <Panel title="3 · Outfits: what each character wears in this episode">
          {cast.length === 0 ? (
            <p className="text-[12.5px] text-muted">Set up the people first.</p>
          ) : (
            <>
              <p className="mb-2 text-[12.5px]">
                <Link
                  href={`${base}/looks#all-looks`}
                  className="font-medium text-accent hover:underline"
                  data-testid="prep-all-looks"
                >
                  Plan every character&apos;s looks from the scripts and make a picture of each, all at once
                </Link>
              </p>
              <ul className="space-y-1 text-[12.5px]" data-testid="prep-looks">
                {cast.map(({ c, looks }) => (
                  <Need
                    key={c.id}
                    done={looks > 0}
                    testId="prep-look"
                    what={c.name}
                    detail={looks ? `${looks} look${looks === 1 ? "" : "s"}` : "no outfit yet"}
                    href={`${base}/looks`}
                    todo="Add a look (uniform, school clothes…)"
                    doneText="Dressed"
                  />
                ))}
              </ul>
            </>
          )}
        </Panel>

        <Panel title="4 · Shots: each scene split into the shots that will be filmed">
          <p className="mb-2 text-[12.5px]">
            <Link
              href={`${base}/episodes/${episode.slug}/shots#all-shots`}
              className="font-medium text-accent hover:underline"
              data-testid="prep-all-shots"
            >
              Plan every scene&apos;s shots with Prism and create them, all at once
            </Link>
          </p>
          <p className="text-[12.5px] text-muted">
            Or by hand:{" "}
            <Link
              href={`${base}/episodes/${episode.slug}/breakdown`}
              className="text-accent hover:underline"
              data-testid="prep-breakdown"
            >
              Breakdown
            </Link>{" "}
            (which shot covers which line) and{" "}
            <Link
              href={`${base}/storyboard?ep=${episode.slug}`}
              className="text-accent hover:underline"
              data-testid="prep-storyboard"
            >
              Storyboard
            </Link>
            .
          </p>
        </Panel>
      </div>
    </div>
  );
}

function StepChip({ n, done, label, detail }: { n: number; done: boolean; label: string; detail: string }) {
  return (
    <li
      className={cn("border px-3 py-2", done ? "border-pass/50 bg-pass/5" : "border-line bg-panel")}
      data-testid="prep-step"
      data-done={done}
    >
      <div className="font-medium">
        {done ? "✓ " : `${n}. `}
        {label}
      </div>
      <div className="text-[11.5px] text-muted">{detail}</div>
    </li>
  );
}

function Need({
  done,
  what,
  detail,
  href,
  todo,
  doneText,
  testId,
}: {
  done: boolean;
  what: string;
  detail: string;
  href: string;
  todo: string;
  doneText: ReactNode;
  testId: string;
}) {
  return (
    <li className="flex flex-wrap items-center gap-x-2" data-testid={testId} data-done={done}>
      <span className={done ? "text-pass" : "text-warn"}>{done ? "✓" : "•"}</span>
      <span className="font-medium">{what}</span>
      <span className="text-muted">{detail}</span>
      <Link href={href} className={cn("hover:underline", done ? "text-muted" : "text-accent")}>
        {done ? doneText : todo}
      </Link>
    </li>
  );
}
