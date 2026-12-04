import Link from "next/link";
import type { ReactNode } from "react";
import { FoldPanel } from "@/components/fold-panel";
import { PageHeader } from "@/components/ui";
import { episodePrep } from "@/domain/episode-prep";
import { episodeLines } from "@/domain/voices";
import { coverPictureOfLocation } from "@/domain/generation/cover-art";
import { hasStoredImage } from "@/domain/generation/subject-image";
import type { Episode, ProjectData } from "@/domain/schemas";
import { canonicalRefOf } from "@/domain/visual-bible";
import { cn } from "@/lib/utils";
import { autoUseShotClips, episodeClipsStateOrNull } from "@/server/episode-clips";
import { autoUseShotPictures } from "@/server/episode-frames";
import { episodeSoundsStateOrNull } from "@/server/episode-sounds";
import { PrepForm } from "./prep-form";

/**
 * NEXT STEP, one Episode at a time: 1) its places become Locations and its speakers Characters (free, one click),
 * 2) their pictures, 3) what everyone wears, 4) each scene's shots, 5) a picture of every shot, 6) a voice for every
 * line, 7) a clip of every shot, 8) the sound of every shot; then it is watched. The step to do next is said at the top, and a step that is done
 * is folded away so the next one is the one in front.
 */
export async function PrepView({ data: loaded, episode }: { data: ProjectData; episode: Episode }) {
  // a finished picture becomes its Shot's picture (a Shot with none only), so step 5 counts it; a finished clip its
  // Shot's clip, so step 7 counts it
  const data = await autoUseShotClips(await autoUseShotPictures(loaded, episode.id), episode.id);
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
  const framed = new Set((data.productionFrameSelections ?? []).map((s) => s.shotId));
  const pictured = shots.filter((s) => framed.has(s.id)).length;
  const shotsHref = `${base}/episodes/${episode.slug}/shots`;
  // the lines the shots speak, and those with a chosen take (a voice made here, or a recording)
  const spoken = episodeLines(data, episode.id);
  const voiced = spoken.filter((l) =>
    data.takes.some((t) => t.dialogueLineId === l.line.id && t.selected && !t.archived),
  ).length;
  const voicesHref = `${base}/voices?ep=${episode.slug}`;
  // the shots with a clip that is up to date (null: the clips could not be worked out right now)
  const clips = shots.length ? await episodeClipsStateOrNull(data, episode) : null;
  const filmed = clips
    ? // a shot that holds its picture instead of a clip (a cut to black) is done too
      clips.scenes.flatMap((x) => x.shots).filter((x) => (x.clip && !x.clip.outOfDate) || x.noClip).length
    : 0;
  const filmHref = `${base}/film?ep=${episode.slug}`;
  // the shots whose sound fits their clip (null: the sounds could not be read, e.g. before migration 0074)
  const sounds = shots.length ? await episodeSoundsStateOrNull(data, episode) : null;
  const sounded = sounds ? sounds.scenes.flatMap((x) => x.shots).filter((x) => x.sound?.fits).length : 0;
  const soundHref = `${base}/sound?ep=${episode.slug}`;

  const steps = [
    {
      n: 1,
      done: setUp,
      label: "Places and people",
      detail: `${placed}/${scenes.length} scenes placed · ${linked}/${lines.length} lines linked`,
      next: {
        text: "Say where each scene happens and who speaks in it.",
        href: "#prep-1",
        go: "Go to step 1",
      },
    },
    {
      n: 2,
      done: setUp && pictures,
      label: "Their pictures",
      detail: `${locations.filter((x) => x.pictured).length + cast.filter((x) => x.pictured).length}/${locations.length + cast.length} have pictures`,
      next: {
        text: "Make the pictures of this episode's places and people, so each is drawn the same way in every shot.",
        href: "#prep-2",
        go: "Go to step 2",
      },
    },
    {
      n: 3,
      done: setUp && dressed,
      label: "Outfits (looks)",
      detail: `${cast.filter((x) => x.looks > 0).length}/${cast.length} characters dressed`,
      next: {
        text: "Plan what everyone wears and make a picture of each outfit.",
        href: `${base}/looks#all-looks`,
        go: "Open the looks",
      },
    },
    {
      n: 4,
      done: scenes.length > 0 && withShots === scenes.length,
      label: "Shots",
      detail: `${withShots}/${scenes.length} scenes have shots${shots.length ? ` · ${shots.length} shot${shots.length === 1 ? "" : "s"}` : ""}`,
      next: {
        text: "Have Prism plan the shots of every scene, look them over and create them.",
        href: `${shotsHref}#all-shots`,
        go: "Plan the shots",
      },
    },
    {
      n: 5,
      done: shots.length > 0 && pictured === shots.length,
      label: "Pictures of the shots",
      detail: `${pictured}/${shots.length} shots have a picture`,
      next: {
        text: "Make a picture of every shot: the frame each one is filmed from.",
        href: `${shotsHref}#all-frames`,
        go: "Make the pictures",
      },
    },
    {
      n: 6,
      done: shots.length > 0 && voiced === spoken.length,
      label: "Voices",
      detail: spoken.length ? `${voiced}/${spoken.length} lines have a voice` : "no spoken lines",
      next: {
        text: "Give every speaker a voice and record each line in it.",
        href: voicesHref,
        go: "Open the voices",
      },
    },
    {
      n: 7,
      done: shots.length > 0 && filmed === shots.length,
      label: "Clips",
      detail: clips ? `${filmed}/${shots.length} shots filmed` : "clips unavailable right now",
      next: {
        text: "Approve the shots for filming, then film each shot's picture as its clip.",
        href: filmHref,
        go: "Film the shots",
      },
    },
    {
      n: 8,
      done: shots.length > 0 && sounded === shots.length,
      label: "Sound",
      detail: sounds ? `${sounded}/${shots.length} shots have their sound` : "sound unavailable right now",
      next: {
        text: "Make each scene's background, then each filmed shot's sound effects, at the length of its clip.",
        href: soundHref,
        go: "Make the sound",
      },
    },
  ];
  const next = steps.find((x) => !x.done) ?? null;
  const done = (n: number) => steps[n - 1]!.done;

  return (
    <div>
      <PageHeader
        title={`Next step — ${episode.title}`}
        subtitle="Every step of an episode, from its places and people to a clip of every shot, in order. One episode at a time."
      />
      <div className="space-y-4 p-6">
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-[13px]",
            next ? "border-accent/60 bg-accent/5" : "border-pass/50 bg-pass/5",
          )}
          data-testid="prep-next"
          data-step={next?.n ?? "done"}
        >
          {next ? (
            <>
              <span>
                <span className="font-medium">
                  Next: step {next.n}, {next.label.toLowerCase()}.
                </span>{" "}
                <span className="text-muted">{next.next.text}</span>
              </span>
              <Link
                href={next.next.href}
                className="inline-flex h-7 shrink-0 items-center rounded-lg border border-transparent prism-gradient shadow-glow px-3 text-[12px] font-medium text-white hover:brightness-110"
                data-testid="prep-next-go"
              >
                {next.next.go}
              </Link>
            </>
          ) : (
            <>
              <span>
                <span className="font-medium text-pass">
                  ✓ Every shot of this episode is filmed and has its sound.
                </span>{" "}
                <span className="text-muted">
                  Put it together: the clips in order, with the lines and sound under them.
                </span>
              </span>
              <Link
                href={`${base}/edit?ep=${episode.slug}`}
                className="shrink-0 text-accent hover:underline"
                data-testid="prep-next-go"
              >
                Open Edit &amp; render
              </Link>
            </>
          )}
        </div>
        <ol className="grid gap-2 text-[12.5px] md:grid-cols-4 xl:grid-cols-8" data-testid="prep-steps">
          {steps.map((x) => (
            <StepChip key={x.n} n={x.n} done={x.done} label={x.label} detail={x.detail} />
          ))}
        </ol>

        <FoldPanel id="prep-1" title="1 · Places and people" done={done(1)} summary={steps[0]!.detail}>
          <PrepForm
            resetKey={`${places.map((p) => `${p.key}:${p.current?.id ?? ""}`).join("|")}#${people.map((p) => `${p.key}:${p.current?.id ?? ""}`).join("|")}`}
            slug={slug}
            episodeId={episode.id}
            places={places}
            people={people}
            locations={data.locations.filter((l) => !l.trashedAt).map((l) => ({ id: l.id, name: l.name }))}
            characters={data.characters.filter((c) => !c.trashedAt).map((c) => ({ id: c.id, name: c.name }))}
          />
        </FoldPanel>

        <FoldPanel
          id="prep-2"
          title="2 · Pictures: every place and person drawn the same way in every shot"
          done={done(2)}
          summary={steps[1]!.detail}
        >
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
        </FoldPanel>

        <FoldPanel
          id="prep-3"
          title="3 · Outfits: what each character wears in this episode"
          done={done(3)}
          summary={steps[2]!.detail}
        >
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
        </FoldPanel>

        <FoldPanel
          id="prep-4"
          title="4 · Shots: each scene split into the shots that will be filmed"
          done={done(4)}
          summary={steps[3]!.detail}
        >
          <p className="mb-2 text-[12.5px]">
            <Link
              href={`${shotsHref}#all-shots`}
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
        </FoldPanel>

        <FoldPanel
          id="prep-5"
          title="5 · Pictures of the shots: the frame each shot is filmed from"
          done={done(5)}
          summary={steps[4]!.detail}
        >
          {shots.length === 0 ? (
            <p className="text-[12.5px] text-muted">Plan the shots first.</p>
          ) : (
            <>
              <p className="mb-2 text-[12.5px]">
                <Link
                  href={`${shotsHref}#all-frames`}
                  className="font-medium text-accent hover:underline"
                  data-testid="prep-all-frames"
                >
                  Fill in what each shot still needs and make a picture of every shot, all at once
                </Link>
              </p>
              <p className="text-[12.5px] text-muted" data-testid="prep-frames-count">
                {pictured} of {shots.length} shot{shots.length === 1 ? "" : "s"}{" "}
                {pictured === 1 ? "has" : "have"} a picture. Or one at a time: open a shot and make its
                Production Frame there.
              </p>
            </>
          )}
        </FoldPanel>

        <FoldPanel
          id="prep-6"
          title="6 · Voices: a voice for every speaker, and every line recorded in it"
          done={done(6)}
          summary={steps[5]!.detail}
        >
          {shots.length === 0 ? (
            <p className="text-[12.5px] text-muted">Plan the shots first.</p>
          ) : spoken.length === 0 ? (
            <p className="text-[12.5px] text-muted">No shot in this episode has a spoken line.</p>
          ) : (
            <>
              <p className="mb-2 text-[12.5px]">
                <Link
                  href={voicesHref}
                  className="font-medium text-accent hover:underline"
                  data-testid="prep-voices"
                >
                  Give each speaker a voice and record every line
                </Link>
              </p>
              <p className="text-[12.5px] text-muted" data-testid="prep-voices-count">
                {voiced} of {spoken.length} line{spoken.length === 1 ? "" : "s"}{" "}
                {voiced === 1 ? "has" : "have"} a voice.
              </p>
            </>
          )}
        </FoldPanel>

        <FoldPanel
          id="prep-7"
          title="7 · Clips: film each shot's picture, at the length of its lines"
          done={done(7)}
          summary={steps[6]!.detail}
        >
          {shots.length === 0 ? (
            <p className="text-[12.5px] text-muted">Plan the shots first.</p>
          ) : (
            <>
              <p className="mb-2 text-[12.5px]">
                <Link
                  href={filmHref}
                  className="font-medium text-accent hover:underline"
                  data-testid="prep-film"
                >
                  Approve the shots and film them
                </Link>
              </p>
              <p className="text-[12.5px] text-muted" data-testid="prep-film-count">
                {clips
                  ? `${filmed} of ${shots.length} shot${shots.length === 1 ? "" : "s"} ${filmed === 1 ? "is" : "are"} filmed. A shot with lines is filmed once its lines are recorded (step 6).`
                  : "The clips could not be worked out right now. Reload the page to try again."}
              </p>
            </>
          )}
        </FoldPanel>

        <FoldPanel
          id="prep-8"
          title="8 · Sound: each filmed shot's ambience and effects, at the length of its clip"
          done={done(8)}
          summary={steps[7]!.detail}
        >
          {shots.length === 0 ? (
            <p className="text-[12.5px] text-muted">Plan the shots first.</p>
          ) : (
            <>
              <p className="mb-2 text-[12.5px]">
                <Link
                  href={soundHref}
                  className="font-medium text-accent hover:underline"
                  data-testid="prep-sound"
                >
                  Make the sound of the filmed shots
                </Link>
              </p>
              <p className="text-[12.5px] text-muted" data-testid="prep-sound-count">
                {sounds
                  ? `${sounded} of ${shots.length} shot${shots.length === 1 ? "" : "s"} ${sounded === 1 ? "has" : "have"} their sound. A shot's sound is made once it is filmed (step 7).`
                  : "The sounds could not be read right now. Reload the page to try again."}
              </p>
            </>
          )}
        </FoldPanel>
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
