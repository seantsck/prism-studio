import Link from "next/link";
import type { ReactNode } from "react";
import { Panel } from "@/components/ui";
import { ZoomImage } from "@/components/zoom-image";
import { REFERENCE_PHOTOS_BEST } from "@/domain/generation/reference-plan";
import { TEST_ENGINE_NOTE, VIEW_ENGINE_NOTES } from "@/domain/generation/view-engines";
import type { ViewsQuote } from "@/server/reference-views";
import { cn } from "@/lib/utils";

import { ViewChecklist, type ViewEngine, type ViewState } from "./view-checklist";

export type { ViewEngine, ViewState };

/**
 * A Character's reference pictures, made from its page: 3. the photos that make the likeness best, and 4. the six
 * views, made with the engine the creator picks, each at its exact price. A finished view is shown here and added to
 * the reference set in one click; what is in the set is what the Visual Bible below reads (the front view becomes the
 * canonical identity).
 */
export function ReferenceViewsPanel({
  slug,
  characterId,
  name,
  quote,
  states,
  failures,
  newer,
  takes,
  locked,
  jobs,
  latest,
  pictures,
  engines,
  suggestedEngine,
  photos,
  studioHref,
  batchId,
  atOnce,
  activeInProject,
  photoUpload,
  photoPreviews = [],
  firstStep = 3,
  title = "Reference pictures",
  fromActor = null,
}: {
  /** the photos' step number on the page (1 on an Actor's page, which has no sheet before it) */
  /** the number of its first inner step (0: its inner steps are not numbered, the page numbers its sections) */
  firstStep?: number;
  title?: string;
  /** played by an Actor: its views start from the Actor's locked references (shown above), not from photos */
  fromActor?: { name: string; views: number; style: string } | null;
  slug: string;
  characterId: string;
  name: string;
  quote: ViewsQuote;
  states: Record<string, ViewState>;
  /** views whose newest try failed: why */
  failures: Record<string, string>;
  /** a newer take of a view already in the set */
  newer: Record<string, { attemptId: string; url: string | null }>;
  /** every finished take of each view, other than the picture in it (the options to choose from) */
  takes: Record<string, Array<{ attemptId: string; url: string | null; engine: string }>>;
  /** views whose picture is locked in place */
  locked: Record<string, boolean>;
  /** generations still running for each view (to stop them) */
  jobs: Record<string, string[]>;
  /** each view's newest try: what the run tracker follows */
  latest: Record<string, { attemptId: string; status: string }>;
  /** each view's picture: the one in the set, or the newest finished take (`attemptId`) waiting to be added */
  pictures: Record<string, { url: string | null; attemptId: string | null; assetId?: string | null }>;
  /** the engines that can make views; `quote` is priced with the chosen one (`quote.model`) */
  engines: ViewEngine[];
  suggestedEngine: string;
  photos: number;
  studioHref: string;
  /** one id per page view: pressing the same button twice never makes the same views twice */
  batchId: string;
  /** how many generations this project runs at once */
  atOnce: number;
  /** generations running in this project now */
  activeInProject: number;
  /** where the creator adds photos of the Character (step 3) */
  photoUpload?: ReactNode;
  /** the Character's own photos (step 3): what every view is made from */
  photoPreviews?: Array<{ assetId: string; url: string | null; label: string }>;
}) {
  const [low, high] = REFERENCE_PHOTOS_BEST;
  return (
    <div id="reference-views" className="scroll-mt-4 xl:col-span-2">
      <Panel
        title={title}
        actions={
          <Link href={studioHref} className="text-[12px] text-accent hover:underline">
            Open the Reference Studio
          </Link>
        }
      >
        <div
          className="grid gap-4 text-[12.5px] md:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)]"
          data-testid="reference-plan"
        >
          <div className="space-y-1">
            {fromActor ? (
              <div className="space-y-1" data-testid="reference-from-actor">
                <div className="font-medium">
                  {firstStep ? `${firstStep}. ` : ""}From {fromActor.name}&apos;s references
                </div>
                <p className="text-muted">
                  {!fromActor.views
                    ? `${fromActor.name} has no reference views yet: make them on ${fromActor.name}'s page first, so each view here is redrawn from the matching one.`
                    : fromActor.style
                      ? `Each view starts from ${fromActor.name}'s matching locked reference above, redrawn as ${fromActor.style}. No photos are needed.`
                      : `Each view starts from ${fromActor.name}'s matching locked reference above, drawn as the Character bible describes (its Art style is empty, so as photographs).`}
                </p>
              </div>
            ) : (
              <>
                <div className="font-medium">
                  {firstStep ? `${firstStep}. ` : ""}Photos (optional, best for a real face)
                </div>
                <p className="text-muted">
                  {low} to {high} photos: face large, sharp and evenly lit; front, 3/4 and side; one full
                  body. No sunglasses, filters or group shots.
                </p>
                <p
                  className={photos >= low && photos <= high ? "text-pass" : "text-faint"}
                  data-testid="reference-plan-photos"
                >
                  You have {photos} photo{photos === 1 ? "" : "s"}.
                </p>
                {photoPreviews.length > 0 ? (
                  <div className="pt-1" data-testid="reference-photos">
                    <div className="text-[11.5px] text-muted">Every view is made from these:</div>
                    <ul className="mt-1 flex flex-wrap gap-1.5">
                      {photoPreviews.map((p) => (
                        <li
                          key={p.assetId}
                          className="h-20 overflow-hidden rounded-[3px] border border-line2 bg-[#1b1b1e]"
                          title={p.label}
                          data-testid="reference-photo"
                          data-asset={p.assetId}
                        >
                          {p.url ? (
                            <ZoomImage
                              src={p.url}
                              alt={p.label}
                              wrapperClassName="block h-full"
                              className="h-full w-auto object-contain"
                              caption={p.label}
                            />
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {photoUpload ? <div className="pt-1.5">{photoUpload}</div> : null}
              </>
            )}
            <p className="pt-1 text-[11.5px] text-muted" data-testid="reference-views-start">
              {quote.restyled.length
                ? `${quote.restyled.length === quote.views.length ? "Every view" : `${quote.restyled.length} of the views`} ${quote.restyled.length === 1 || quote.restyled.length === quote.views.length ? "is" : "are"} ${quote.restyledFrom ? `${quote.restyledFrom}'s` : "the actor's"} matching view, redrawn as ${quote.artStyle}: the same pose, angle and framing.${quote.restyled.length < quote.views.length ? " The others are made from the photos." : ""}${quote.hasStyleAnchor ? ` Each also matches ${name}'s views made so far, so they look like one drawing.` : quote.castStyleFrom ? ` The first one matches the style of ${quote.castStyleFrom}'s pictures (the style only, not the face), so the cast looks drawn by the same hand; the next ones match ${name}'s own.` : ` Tip: make one view first, any one you like; the others then match its look.`}`
                : quote.likenessFrom
                  ? `Every view is made from ${quote.likenessFrom}'s ${quote.startAssetIds.length === 1 ? "photo" : `${quote.startAssetIds.length} photos`}${quote.artStyle ? `, drawn as ${quote.artStyle}` : ""}.`
                  : quote.startsFrom === "photos"
                    ? `Every view is made from your ${photos === 1 ? "photo" : `${Math.min(photos, high)} photos`}${quote.artStyle ? `, drawn as ${quote.artStyle}` : ""}.`
                    : quote.startsFrom === "front"
                      ? "The other views are made from the front view, so they keep its face."
                      : `With no photos, the front view is made from ${name}'s description. Make it first: the other views are then made from it and keep its face. Made all at once from the description, each view is drawn separately and faces can differ.`}
            </p>
            <div className="space-y-1.5 pt-3" data-testid="reference-engines">
              <div className="font-medium">Which engine?</div>
              <ul className="space-y-1.5">
                {[...engines]
                  // the suggested engine first, then the others that can be used
                  .sort(
                    (a, b) =>
                      Number(b.value === suggestedEngine) - Number(a.value === suggestedEngine) ||
                      Number(b.available) - Number(a.available),
                  )
                  .map((e) => {
                    const note = VIEW_ENGINE_NOTES[e.value] ?? (e.paid ? null : TEST_ENGINE_NOTE);
                    if (!note) return null;
                    const chosen = e.value === quote.model;
                    const card = (
                      <>
                        <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                          <span className="font-medium">
                            {e.label}
                            {e.value === suggestedEngine ? (
                              <span className="ml-1 text-[11px] font-normal text-accent">suggested</span>
                            ) : null}
                          </span>
                          <span className="text-[11px] text-muted">{note.when}</span>
                        </div>
                        <p className="text-[11.5px] text-muted">{note.why}</p>
                        {!e.available ? (
                          <p className="text-[11px] text-warn">Not available: {e.unavailable}.</p>
                        ) : null}
                      </>
                    );
                    return (
                      <li
                        key={e.value}
                        className={cn(
                          "rounded-[3px] border",
                          chosen ? "border-accent/60 bg-accent/5" : "border-line",
                          !e.available && "opacity-60",
                        )}
                        data-testid="reference-engine"
                        data-engine={e.value}
                        data-chosen={chosen ? "1" : "0"}
                      >
                        {e.available && !chosen ? (
                          // choosing an engine here is the same as choosing it in the list beside the views
                          <Link
                            href={`?engine=${encodeURIComponent(e.value)}#reference-views`}
                            scroll={false}
                            replace
                            className="block px-2 py-1 hover:bg-panel2"
                            data-testid="reference-engine-choose"
                            aria-label={`Use ${e.label} for the views`}
                          >
                            {card}
                          </Link>
                        ) : (
                          <div className="px-2 py-1">{card}</div>
                        )}
                      </li>
                    );
                  })}
              </ul>
              <p className="text-[11px] text-faint">
                Each view&apos;s exact price for the engine picked is shown beside it.
              </p>
            </div>
          </div>

          <ViewChecklist
            step={firstStep ? firstStep + 1 : 0}
            slug={slug}
            characterId={characterId}
            views={quote.views.map((v) => ({
              id: v.id,
              label: v.label,
              state: states[v.id] ?? "missing",
              costUsd: v.costUsd,
              problem: v.problem,
              failed: failures[v.id] ?? null,
              pictureUrl: pictures[v.id]?.url ?? null,
              attemptId: pictures[v.id]?.attemptId ?? null,
              pictureAssetId: pictures[v.id]?.assetId ?? null,
              newer: newer[v.id] ?? null,
              takes: takes[v.id] ?? [],
              locked: !!locked[v.id],
              jobIds: jobs[v.id] ?? [],
              latestAttemptId: latest[v.id]?.attemptId ?? null,
            }))}
            paid={quote.paid}
            engine={quote.model}
            engines={engines}
            suggestedEngine={suggestedEngine}
            modelLabel={quote.modelLabel}
            batchId={batchId}
            atOnce={atOnce}
            activeInProject={activeInProject}
            studioHref={studioHref}
          />
        </div>
      </Panel>
    </div>
  );
}
