import Link from "next/link";
import { Badge, Button, Field, PageHeader, Panel } from "@/components/ui";
import { DeleteSubjectButton } from "@/components/studio/archive";
import { saveLocation, setLocationLocked } from "@/server/actions";
import { createLocationViewFromReference, uploadLocationView } from "@/server/location-view-actions";
import { requireProject, requireProjectFresh } from "@/server/repo";
import { LocationSetPanel } from "@/components/locations/location-set-panel";
import { AllLocationsPanel } from "@/components/locations/all-locations-panel";
import { misplacedScenes } from "@/domain/location-set";
import {
  autoAddLocationSet,
  locationAttempts,
  locationPicturesMade,
  locationSetState,
  quoteLocationSet,
  SUGGESTED_LOCATION_MODEL,
} from "@/server/location-set";
import { ActionForm } from "@/components/action-form";
import { LocationViewCard, LocationViewSpecFields } from "@/components/location-views/location-view-ui";
import { checkLocationViewImage } from "@/domain/location-view";
import { SubjectImagePanel } from "@/components/images/subject-image-panel";
import { LocationVisualBiblePanel } from "@/components/images/location-visual-bible-panel";
import { subjectImageState } from "@/server/subject-images";
import { LocationLibraryPanel, LocationLibraryToggle } from "@/components/locations/location-library";
import { loadLocationLibrary } from "@/server/character-library";
import { getRepo } from "@/server/repo";
import { UseInProject } from "@/components/library/use-in-project";
import { LocationAi } from "@/components/locations/location-ai";
import type { WritingProposal } from "@/data/writing-repository";
import { isLocationRequest, locationSheetThin } from "@/domain/location-ai";
import type { Location } from "@/domain/schemas";
import { quoteLocationFill } from "@/server/series-start";
import { getWritingRepo } from "@/server/story";
import { autoFillLocation } from "@/server/sheet-autofill";

export default async function LocationsPage({
  params,
  searchParams,
}: {
  params: Promise<{ project: string }>;
  searchParams: Promise<{ open?: string; new?: string }>;
}) {
  const { project: slug } = await params;
  const { open, new: isNew } = await searchParams;
  let data = await requireProject(slug);
  // the pictures made from each Location's set go into its Visual Bible as they finish (an empty place only)
  let added = 0;
  for (const l of data.locations)
    if (!l.trashedAt) added += (await autoAddLocationSet(data, l, await locationAttempts(l.id))).length;
  if (added) data = await requireProjectFresh(slug);
  const library = await loadLocationLibrary();
  const inLibrary = data.project.purpose === "library";
  const projects = inLibrary
    ? (await (await getRepo()).listProjects())
        .filter((p) => p.purpose !== "library")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map((p) => ({ slug: p.slug, title: p.title }))
    : [];
  const saved = new Set(
    (await (await getRepo()).locationLibraryEntries()).entries
      .filter((e) => e.projectId === data.project.id)
      .map((e) => e.locationId),
  );
  // the newest "Fill in with Prism" request per Location (kept with Episode 1), until it is applied or discarded
  const aiLatest = new Map<string, WritingProposal>();
  const firstEpisode = [...data.episodes].sort((a, b) => a.number - b.number)[0];
  if (firstEpisode) {
    const writing = await getWritingRepo();
    for (const s of await writing.listSessions(data.project.id, firstEpisode.id))
      for (const p of await writing.listProposals(data.project.id, s.id))
        for (const l of data.locations)
          if (isLocationRequest(p.instruction, l.id) && p.createdAt > (aiLatest.get(l.id)?.createdAt ?? ""))
            aiLatest.set(l.id, p);
  }
  const latestOpen = (id: string) => {
    const p = aiLatest.get(id);
    return p && p.status !== "rejected" && p.status !== "accepted" ? p : null;
  };
  // Prism's answer fills in each Location's empty fields at once; what was written stays for review
  const filledFor = new Map<string, string[]>();
  const closed = new Set<string>();
  const locations: Location[] = [];
  for (const l of data.locations) {
    const auto = await autoFillLocation(data, l, latestOpen(l.id));
    locations.push(auto.location);
    filledFor.set(l.id, auto.filled);
    if (auto.proposalDone) closed.add(l.id);
  }
  const latestFor = (id: string) => (closed.has(id) ? null : latestOpen(id));
  const hidden = <input type="hidden" name="projectSlug" value={slug} />;
  const named = (xs: Array<{ name: string; description: string }>) =>
    xs.map((x) => (x.description ? `${x.name}: ${x.description}` : x.name)).join("\n");
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const viewsOf = (locationId: string) =>
    (data.locationViews ?? [])
      .filter((v) => v.locationId === locationId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  // Phase 5B-I1: each Location's generated images (its own subject attempts)
  const images = new Map(
    await Promise.all(
      data.locations.map(
        async (l) => [l.id, await subjectImageState({ kind: "location", locationId: l.id }, data)] as const,
      ),
    ),
  );

  // what Prism filling in each Location costs, and with which writer (the all-locations step)
  const fills = new Map<string, number | null>();
  let fillWriter: { model: string; label: string; paid: boolean } | null = null;
  for (const l of data.locations) {
    const q = quoteLocationFill(data, l.id);
    fills.set(l.id, q.ok ? (q.paid ? q.usd : 0) : null);
    if (q.ok && !fillWriter) fillWriter = { model: q.model, label: q.label, paid: q.paid };
  }
  // each Location's set of pictures: where each view stands, and its price with each engine
  const sets = new Map(
    await Promise.all(
      data.locations.map(async (l) => {
        const quote = await quoteLocationSet(data, l);
        const attempts = images.get(l.id)?.attempts ?? [];
        return [
          l.id,
          {
            views: locationSetState(data, l, attempts),
            made: locationPicturesMade(data, l, attempts),
            misplaced: misplacedScenes(data, l),
            quote,
          },
        ] as const;
      }),
    ),
  );

  return (
    <div>
      <PageHeader
        title="Locations & sets"
        subtitle="Zones and entrances give shots a spatial vocabulary. Each Location can have one optional 3D Set, shared by every Shot set there."
      />
      <div className="grid gap-6 p-6 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0 space-y-3">
          {!inLibrary && locations.some((l) => !l.trashedAt) ? (
            <Panel title="All locations: descriptions and pictures" className="max-w-4xl">
              <div className="p-3" id="all-locations">
                <AllLocationsPanel
                  slug={slug}
                  items={locations
                    .filter((l) => !l.trashedAt)
                    .map((l) => {
                      const set = sets.get(l.id)!;
                      const open = latestFor(l.id);
                      return {
                        id: l.id,
                        name: l.name,
                        locked: l.locked,
                        described: !!l.description.trim(),
                        describing: !!open && (open.status === "queued" || open.status === "running"),
                        fillUsd: fills.get(l.id) ?? null,
                        missing: set.views
                          .filter((v) => v.needed && !v.picture && !v.making)
                          .map((v) => ({ id: v.id, label: v.label })),
                        making: set.views.filter((v) => v.making).length,
                        views: set.views.filter((v) => v.needed || v.picture || v.making),
                        prices: set.quote.prices,
                      };
                    })}
                  engines={sets.values().next().value?.quote.engines ?? []}
                  suggested={SUGGESTED_LOCATION_MODEL}
                  fill={fillWriter}
                />
              </div>
            </Panel>
          ) : null}
          {[...locations, null].map((l) => (
            <details
              key={l?.id ?? "new"}
              id={l ? `location-${l.id}` : undefined}
              open={l ? l.id === open : undefined}
              data-testid={l ? "location-row" : undefined}
              data-name={l?.name}
              className={l ? "border border-line bg-panel" : "border border-dashed border-line2"}
            >
              <summary className="flex items-center justify-between px-4 py-2.5">
                <span className={l ? "font-medium" : "text-muted"}>{l ? l.name : "+ New location"}</span>
                {l ? (
                  <span className="flex items-center gap-1.5">
                    <Badge>{l.zones.length} zones</Badge>
                    <Badge>{l.entrances.length} entrances</Badge>
                    <Badge tone={l.locked ? "pass" : "warn"}>{l.locked ? "locked" : "open"}</Badge>
                  </span>
                ) : null}
              </summary>
              <div className="border-t border-line p-4">
                {l ? (
                  <div className="mb-4 flex justify-end">
                    <LocationLibraryToggle
                      slug={slug}
                      locationId={l.id}
                      saved={saved.has(l.id)}
                      available={library.available}
                    />
                  </div>
                ) : null}
                {l ? (
                  <div className="mb-4 space-y-4">
                    <LocationAi
                      slug={slug}
                      location={l}
                      inStory={!inLibrary}
                      latest={latestFor(l.id)}
                      fillQuote={quoteLocationFill(data, l.id)}
                      refineQuote={quoteLocationFill(data, l.id, null, { refine: true })}
                      prominent={locationSheetThin(l)}
                      filled={filledFor.get(l.id)}
                    />

                    {inLibrary ? (
                      <div className="max-w-4xl">
                        <UseInProject
                          kind="location"
                          id={l.id}
                          name={l.name}
                          projects={projects}
                          saved={saved.has(l.id)}
                          fresh={isNew === "1" && l.id === open}
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {l && sets.get(l.id) ? (
                  <Panel title="Pictures of this place" className="mb-4 max-w-4xl">
                    <div className="p-3">
                      <LocationSetPanel
                        // a view filled (made, or chosen from the pictures already made) starts the ticks afresh
                        key={sets
                          .get(l.id)!
                          .views.map((v) => v.picture?.assetId ?? "")
                          .join("|")}
                        made={sets.get(l.id)!.made}
                        misplaced={sets.get(l.id)!.misplaced}
                        slug={slug}
                        locationId={l.id}
                        name={l.name}
                        views={sets.get(l.id)!.views}
                        engines={sets.get(l.id)!.quote.engines}
                        suggested={SUGGESTED_LOCATION_MODEL}
                        prices={sets.get(l.id)!.quote.prices}
                        problems={sets.get(l.id)!.quote.problems}
                        locked={l.locked}
                      />
                    </div>
                  </Panel>
                ) : null}
                {l ? (
                  <div className="mb-4">
                    <LocationVisualBiblePanel
                      data={data}
                      locationId={l.id}
                      slug={slug}
                      sources={images.get(l.id)?.sources ?? []}
                      models={images.get(l.id)?.models ?? []}
                    />
                  </div>
                ) : null}
                {/* keyed by the sheet: applying Prism's fields shows them here at once */}
                {/* an existing Location saves as you type; keyed by Prism's newest answer and what it filled in, so
                    those fields show here at once while the creator's own saves never reload it under their cursor */}
                <ActionForm
                  key={
                    l
                      ? `${l.id}:${latestFor(l.id)?.id ?? ""}:${latestFor(l.id)?.status ?? ""}:${(filledFor.get(l.id) ?? []).join(",")}:${l.locked}`
                      : "new"
                  }
                  action={saveLocation}
                  saveAsYouType={!!l && !l.locked}
                  className="grid max-w-4xl grid-cols-2 gap-3"
                  data-testid={l ? "location-sheet" : undefined}
                >
                  {hidden}
                  {l ? <input type="hidden" name="id" value={l.id} /> : null}
                  <Field label="Name" className="col-span-2">
                    <input name="name" defaultValue={l?.name ?? ""} required disabled={l?.locked} />
                  </Field>
                  <Field label="Description" className="col-span-2">
                    <textarea
                      name="description"
                      rows={2}
                      defaultValue={l?.description ?? ""}
                      disabled={l?.locked}
                    />
                  </Field>
                  <Field label="Geography" className="col-span-2">
                    <textarea
                      name="geography"
                      rows={2}
                      defaultValue={l?.geography ?? ""}
                      disabled={l?.locked}
                    />
                  </Field>
                  <Field label="Zones" hint="name: description — one per line">
                    <textarea
                      name="zones"
                      rows={4}
                      defaultValue={named(l?.zones ?? [])}
                      disabled={l?.locked}
                    />
                  </Field>
                  <Field label="Entrances / exits" hint="name: description — one per line">
                    <textarea
                      name="entrances"
                      rows={4}
                      defaultValue={named(l?.entrances ?? [])}
                      disabled={l?.locked}
                    />
                  </Field>
                  <Field label="Lighting">
                    <textarea
                      name="lighting"
                      rows={2}
                      defaultValue={l?.lighting ?? ""}
                      disabled={l?.locked}
                    />
                  </Field>
                  <Field label="Recurring props" hint="One per line">
                    <textarea
                      name="recurringProps"
                      rows={2}
                      defaultValue={(l?.recurringProps ?? []).join("\n")}
                      disabled={l?.locked}
                    />
                  </Field>
                  {!l?.locked ? (
                    <div className="col-span-2">
                      <Button type="submit" variant="primary">
                        {l ? "Save location" : "Create location"}
                      </Button>
                    </div>
                  ) : null}
                </ActionForm>
                {l ? (
                  <ActionForm action={setLocationLocked} className="mt-3">
                    {hidden}
                    <input type="hidden" name="id" value={l.id} />
                    <input type="hidden" name="locked" value={String(!l.locked)} />
                    <Button type="submit">{l.locked ? "Unlock location" : "Lock location"}</Button>
                  </ActionForm>
                ) : null}
                {l ? (
                  <Panel title="Location Views" className="mt-4 max-w-4xl">
                    <div data-testid={`location-views-${l.id}`} className="space-y-3">
                      <p className="text-muted">
                        Canonical viewpoints of this place (Doorway, Window side, Reverse...). Each is one
                        image plus a description of the viewpoint, kept unchanged once saved; a revised view
                        is a new one. A Shot set here can choose a view, and Prism gives that same image to
                        its image generations.
                      </p>
                      {viewsOf(l.id).length > 0 ? (
                        <div className="space-y-1.5">
                          {viewsOf(l.id).map((v) => (
                            <LocationViewCard key={v.id} view={v} asset={assets.get(v.assetId)} />
                          ))}
                        </div>
                      ) : (
                        <p data-testid="location-views-empty" className="text-[12px] text-faint">
                          No Location Views yet.
                        </p>
                      )}
                      <details data-testid="lv-upload" className="border border-line">
                        <summary className="cursor-pointer select-none px-2.5 py-1.5 text-[12px] font-medium">
                          Upload Location View
                        </summary>
                        <ActionForm
                          action={uploadLocationView}
                          resetOnSuccess
                          successMessage="Location View saved"
                          className="grid grid-cols-2 items-end gap-2 border-t border-line p-2.5"
                        >
                          {hidden}
                          <input type="hidden" name="locationId" value={l.id} />
                          <Field
                            label="Image"
                            hint="PNG, JPEG or WebP; any shape (it is never cropped)"
                            className="col-span-2"
                          >
                            <input
                              data-testid="lv-upload-file"
                              type="file"
                              name="file"
                              accept="image/png,image/jpeg,image/webp"
                              required
                              className="!p-0.5"
                            />
                          </Field>
                          <LocationViewSpecFields location={l} testIdPrefix="lv-upload" />
                          <div className="col-span-2">
                            <Button data-testid="lv-upload-submit" size="sm" type="submit">
                              Create Location View
                            </Button>
                          </div>
                        </ActionForm>
                      </details>
                      {l.referenceAssetIds.some((id) => checkLocationViewImage(assets.get(id) ?? null).ok) ? (
                        <details data-testid="lv-from-reference" className="border border-line">
                          <summary className="cursor-pointer select-none px-2.5 py-1.5 text-[12px] font-medium">
                            Use existing Location reference
                          </summary>
                          <ActionForm
                            action={createLocationViewFromReference}
                            resetOnSuccess
                            successMessage="Location View saved"
                            className="grid grid-cols-2 items-end gap-2 border-t border-line p-2.5"
                          >
                            {hidden}
                            <input type="hidden" name="locationId" value={l.id} />
                            <Field label="Reference image" className="col-span-2">
                              <select data-testid="lv-reference-asset" name="assetId" required>
                                {l.referenceAssetIds
                                  .filter((id) => checkLocationViewImage(assets.get(id) ?? null).ok)
                                  .map((id) => (
                                    <option key={id} value={id}>
                                      {assets.get(id)?.name ?? id}
                                    </option>
                                  ))}
                              </select>
                            </Field>
                            <LocationViewSpecFields location={l} testIdPrefix="lv-reference" />
                            <div className="col-span-2 text-[11px] text-muted">
                              The reference stays in this Location&apos;s references; the view reuses its
                              image.
                            </div>
                            <div className="col-span-2">
                              <Button data-testid="lv-reference-submit" size="sm" type="submit">
                                Create Location View
                              </Button>
                            </div>
                          </ActionForm>
                        </details>
                      ) : null}
                    </div>
                  </Panel>
                ) : null}
                {l ? (
                  <div className="mt-4 max-w-4xl" data-testid={`location-images-${l.id}`}>
                    <SubjectImagePanel
                      projectSlug={slug}
                      subject={{ kind: "location", id: l.id }}
                      attempts={images.get(l.id)?.attempts ?? []}
                      models={images.get(l.id)?.models ?? []}
                      sources={images.get(l.id)?.sources ?? []}
                    />
                  </div>
                ) : null}
                {l ? (
                  <Panel title="3D Set" className="mt-4 max-w-4xl">
                    <p className="text-muted">
                      A persistent virtual set for this location: block characters, place the production
                      camera, and render a master frame for any shot set here.
                    </p>
                    <Link
                      href={`/projects/${slug}/locations/${l.id}/3d`}
                      className="mt-2 inline-flex h-7 items-center rounded border border-transparent prism-gradient shadow-glow px-3 text-xs text-white"
                      data-testid={`open-3d-set-${l.id}`}
                    >
                      Open 3D Set
                    </Link>
                  </Panel>
                ) : null}
                {l ? (
                  <div className="mt-4 flex max-w-4xl justify-end">
                    <DeleteSubjectButton slug={slug} kind="location" id={l.id} name={l.name} />
                  </div>
                ) : null}
              </div>
            </details>
          ))}
        </div>
        <div className="space-y-4">
          {inLibrary ? null : (
            <LocationLibraryPanel
              slug={slug}
              projectId={data.project.id}
              locations={library.locations}
              available={library.available}
            />
          )}
        </div>
      </div>
    </div>
  );
}
