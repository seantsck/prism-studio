import { showsOwnerCost } from "@/domain/pricing/user-price";
import Link from "next/link";
import { LocationSetPanel } from "@/components/locations/location-set-panel";
import { locationIntExt, misplacedScenes } from "@/domain/location-set";
import {
  autoAddLocationSet,
  locationAttempts,
  locationPicturesMade,
  locationSetState,
  quoteLocationSet,
  SUGGESTED_LOCATION_MODEL,
} from "@/server/location-set";
import { CastBar } from "@/components/studio/cast-bar";
import { ReferenceStudio } from "@/components/studio/reference-studio";
import { Empty, PageHeader } from "@/components/ui";
import { usd } from "@/domain/generation/reference-studio";
import { LOCATION_VIEW_KINDS, LOCATION_VIEW_KIND_LABEL } from "@/domain/location-view";
import { singleUploadLimit } from "@/lib/upload-policy";
import { referenceStudioState } from "@/server/reference-studio";
import { requireProject, requireProjectFresh } from "@/server/repo";

/**
 * The Reference Studio: one screen that turns a reference photograph into the consistent references a film needs
 * (front, three-quarter, both profiles, half and full body, wardrobe), and lets the creator change an image (hair,
 * clothing, lighting, background), compare the takes, and promote the one they choose to the Visual Bible. It is the
 * front door to the existing Character / Location image pipeline, not a second one.
 */
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ project: string }>;
  searchParams: Promise<{ subject?: string; make?: string; look?: string; from?: string; change?: string }>;
}) {
  const { project: slug } = await params;
  const sp = await searchParams;
  let data = await requireProject(slug);
  const base = `/projects/${slug}/studio`;
  // with no choice in the address, the first Character (else the first Location) is the natural place to start
  const first = data.characters[0]
    ? `character:${data.characters[0].id}`
    : data.locations[0]
      ? `location:${data.locations[0].id}`
      : undefined;
  // a Location's set of pictures made in bulk goes into its Visual Bible as each finishes (an empty place only)
  const wanted = (sp.subject ?? first ?? "").match(/^location:(.+)$/)?.[1];
  const wantedLocation = wanted ? data.locations.find((l) => l.id === wanted && !l.trashedAt) : undefined;
  if (
    wantedLocation &&
    (await autoAddLocationSet(data, wantedLocation, await locationAttempts(wantedLocation.id))).length
  )
    data = await requireProjectFresh(slug);
  const state = await referenceStudioState(data, sp.subject ?? first);
  const subject = state.selected;
  return (
    <div>
      <PageHeader
        title="Reference Studio"
        subtitle="Turn a reference photo into the consistent set of references a film needs."
        actions={
          subject ? (
            <span className="text-[11.5px] text-muted" data-testid="studio-spent">
              {state.spent.charged === 0
                ? `Nothing charged for ${subject.name} yet`
                : `$${state.spent.charged.toFixed(2)} charged for ${subject.name}${
                    showsOwnerCost()
                      ? ` (provider billed ${usd(state.spent.usd)} for ${state.spent.images} image${state.spent.images === 1 ? "" : "s"})`
                      : ""
                  }`}
            </span>
          ) : undefined
        }
      />
      <CastBar base={base} subjects={state.subjects} selected={subject} />
      {subject?.kind === "location" ? (
        <>
          <LocationBrief data={data} locationId={subject.id} slug={slug} />
          <LocationSet data={data} locationId={subject.id} slug={slug} />
        </>
      ) : null}
      {subject ? (
        <ReferenceStudio
          // a different subject is a different workspace: its brief starts fresh
          key={`${subject.kind}:${subject.id}`}
          slug={slug}
          state={state}
          initial={{ make: sp.make, look: sp.look, from: sp.from, change: sp.change }}
          locationViewKinds={LOCATION_VIEW_KINDS.map((k) => ({ id: k, label: LOCATION_VIEW_KIND_LABEL[k] }))}
          // what ONE upload can carry on this deployment (a host limit where it is small): a larger photo is added
          // as a smaller copy made in the browser, and said to be one
          maxUploadBytes={singleUploadLimit(process.env)}
          locationMain={
            subject.kind === "location" && locationIntExt(data, subject.id) === "EXT"
              ? "exterior_view"
              : "interior_view"
          }
        />
      ) : (
        <div className="p-6">
          <Empty>
            This project has no Character or Location yet.{" "}
            <Link href={`/projects/${slug}/characters`} className="text-accent hover:underline">
              Add a Character
            </Link>{" "}
            to start making references.
          </Empty>
        </div>
      )}
    </div>
  );
}

/**
 * What a Location's pictures are drawn from: its written description, geography and lighting, in the story's visual
 * style. Shown above the studio so a place with nothing written is caught before a picture is made from its name alone;
 * it is written (or filled in by Prism from the story) on the Location's own page.
 */
function LocationBrief({
  data,
  locationId,
  slug,
}: {
  data: Awaited<ReturnType<typeof requireProject>>;
  locationId: string;
  slug: string;
}) {
  const l = data.locations.find((x) => x.id === locationId);
  if (!l) return null;
  const href = `/projects/${slug}/locations?open=${l.id}#location-${l.id}`;
  const style = (data.bible?.visualStyle ?? "").trim();
  const parts = [
    ["Description", l.description],
    ["Geography", l.geography],
    ["Lighting", l.lighting],
  ].filter(([, v]) => v.trim());
  return (
    <div
      className="mx-6 mt-4 rounded-[3px] border border-line bg-panel px-4 py-3 text-[12.5px]"
      data-testid="studio-location-brief"
      data-described={parts.length > 0}
    >
      {parts.length === 0 ? (
        <p className="text-warn">
          {l.name} has no description yet, so a picture would be drawn from its name alone.{" "}
          <Link
            href={href}
            className="font-medium text-accent hover:underline"
            data-testid="studio-location-describe"
          >
            Describe it, or let Prism write it from the story
          </Link>
        </p>
      ) : (
        <>
          <p className="mb-1 text-muted">Every picture of {l.name} is drawn from:</p>
          <dl className="space-y-0.5">
            {parts.map(([k, v]) => (
              <div key={k} className="flex gap-2">
                <dt className="w-20 shrink-0 text-faint">{k}</dt>
                <dd className="whitespace-pre-wrap">{v}</dd>
              </div>
            ))}
          </dl>
          <Link
            href={href}
            className="mt-1 inline-block text-accent hover:underline"
            data-testid="studio-location-edit"
          >
            Change it
          </Link>
        </>
      )}
      {style ? (
        <p className="mt-1 text-[11.5px] text-muted">Drawn in the story&apos;s visual style: {style}</p>
      ) : null}
    </div>
  );
}

/** The Location's four pictures, made together (the same panel as on its Locations page). */
async function LocationSet({
  data,
  locationId,
  slug,
}: {
  data: Awaited<ReturnType<typeof requireProject>>;
  locationId: string;
  slug: string;
}) {
  const l = data.locations.find((x) => x.id === locationId);
  if (!l) return null;
  const attempts = await locationAttempts(l.id);
  const views = locationSetState(data, l, attempts);
  const quote = await quoteLocationSet(data, l);
  return (
    <div
      className="mx-6 mt-3 rounded-[3px] border border-line bg-panel px-4 py-3"
      data-testid="studio-location-set"
    >
      <p className="mb-2 text-[13px] font-medium">The pictures {l.name}&apos;s scenes need, together</p>
      <LocationSetPanel
        key={views.map((v) => v.picture?.assetId ?? "").join("|")}
        slug={slug}
        locationId={l.id}
        name={l.name}
        views={views}
        made={locationPicturesMade(data, l, attempts)}
        misplaced={misplacedScenes(data, l)}
        engines={quote.engines}
        suggested={SUGGESTED_LOCATION_MODEL}
        prices={quote.prices}
        problems={quote.problems}
        locked={l.locked}
      />
    </div>
  );
}
