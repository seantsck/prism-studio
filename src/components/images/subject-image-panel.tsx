import { priceText } from "@/domain/pricing/user-price";
import Link from "next/link";
import { ActionForm } from "@/components/action-form";
import { Badge, Button, Field, Panel } from "@/components/ui";
import { ZoomImage } from "@/components/zoom-image";
import type { SubjectAttemptView } from "@/data/generation-repository";
import {
  CHARACTER_IMAGE_INTENTS,
  LOCATION_IMAGE_INTENTS,
  SUBJECT_IMAGE_INTENT_LABEL,
} from "@/domain/generation/subject-image";
import { IDENTITY_SLOTS } from "@/domain/schemas";
import { assetUrl } from "@/lib/utils";
import type { EditSource, HostedMattingOffer, ImageModelOption } from "@/server/subject-images";
import {
  startSubjectImage,
  saveAsCharacterReference,
  saveAsLocationReference,
  saveAsLocationView,
  saveAsLookReference,
  removeBackground,
} from "@/server/subject-image-actions";
import { setCanonicalIdentity, setCharacterCutout } from "@/server/visual-bible-actions";
import { setCanonicalLocation } from "@/server/location-visual-bible-actions";
import { LOCATION_VIEW_KINDS, LOCATION_VIEW_KIND_LABEL } from "@/domain/location-view";
import { RefreshWhileActive } from "./refresh-while-active";

const ACTIVE = new Set(["queued", "running"]);

/**
 * Phase 5B-I1: "Generate Image" for a Character or a Location. The normal path is one button; the model, aspect and
 * direction live under Advanced. Results are immutable: "Use as …" only points a reference at a generated image.
 */
export function SubjectImagePanel(props: {
  projectSlug: string;
  subject:
    | { kind: "character"; id: string; looks: Array<{ id: string; name: string }> }
    | { kind: "location"; id: string };
  attempts: SubjectAttemptView[];
  models: ImageModelOption[];
  /** Phase 5B-I2: images of this subject that Edit Image may start from (its references and generated images). */
  sources?: EditSource[];
  /** Phase 5B-I3b: the explicit, paid High Quality Removal offer (hosted). */
  hostedMatting?: HostedMattingOffer;
}) {
  const { subject } = props;
  const intents = subject.kind === "character" ? CHARACTER_IMAGE_INTENTS : LOCATION_IMAGE_INTENTS;
  const usable = props.models.filter((m) => m.available);
  const preferred = usable.find((m) => !m.paid) ?? usable[0] ?? null;
  const active = props.attempts.some((a) => ACTIVE.has(a.attempt.status));
  const sources = props.sources ?? [];
  const editors = usable.filter((m) => m.editing);
  const preferredEditor = editors.find((m) => !m.paid) ?? editors[0] ?? null;
  const anyTransparency = usable.some((m) => m.transparency);
  const sourceLabel = new Map(sources.map((s) => [s.assetId, s.label]));
  const qualities = [...new Set(usable.flatMap((m) => m.qualities))];
  const hidden = (
    <>
      <input type="hidden" name="projectSlug" value={props.projectSlug} />
      <input type="hidden" name="subjectKind" value={subject.kind} />
      <input type="hidden" name="subjectId" value={subject.id} />
    </>
  );
  return (
    <Panel
      title="Images"
      actions={
        <span className="flex items-center gap-2">
          <Link
            href={`/projects/${props.projectSlug}/studio?subject=${subject.kind}:${subject.id}`}
            className="text-[11.5px] text-accent hover:underline"
            data-testid="subject-image-open-studio"
          >
            Open in Reference Studio
          </Link>
          {active ? <Badge tone="warn">Generating…</Badge> : null}
        </span>
      }
    >
      <div className="space-y-3 p-3" data-testid="subject-images" data-active={active ? "true" : "false"}>
        <RefreshWhileActive active={active} />
        {preferred ? (
          <ActionForm action={startSubjectImage} successMessage="Image queued" className="space-y-2">
            {hidden}
            <div className="flex flex-wrap items-end gap-2">
              <Field label="What to make">
                <select name="intent" data-testid="subject-image-intent" defaultValue={intents[0]}>
                  {intents.map((i) => (
                    <option key={i} value={i}>
                      {SUBJECT_IMAGE_INTENT_LABEL[i]}
                    </option>
                  ))}
                </select>
              </Field>
              {subject.kind === "character" && subject.looks.length > 0 ? (
                <Field label="Look">
                  <select name="lookId" defaultValue="">
                    <option value="">No Look</option>
                    {subject.looks.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                </Field>
              ) : null}
              <Button type="submit" variant="primary" data-testid="subject-image-generate">
                Generate Image
              </Button>
              {anyTransparency ? <TransparentToggle testId="subject-image-transparent" /> : null}
            </div>
            <details>
              <summary className="cursor-pointer text-xs text-muted">Advanced</summary>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                <Field label="Model" hint="Prism suggests a free model first; you choose.">
                  <select
                    name="model"
                    data-testid="subject-image-model"
                    defaultValue={`${preferred.provider}/${preferred.modelId}`}
                  >
                    {props.models.map((m) => (
                      <option
                        key={`${m.provider}/${m.modelId}`}
                        value={`${m.provider}/${m.modelId}`}
                        disabled={!m.available}
                      >
                        {m.label}
                        {m.paid ? " (paid)" : ""}
                        {m.available ? "" : " — unavailable"}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Aspect ratio" hint="Blank uses the model's first option.">
                  <input name="aspectRatio" placeholder={preferred.aspectRatios[0] ?? ""} />
                </Field>
                <Field label="Direction" hint="Added to what Prism already knows from the Bible.">
                  <textarea name="direction" rows={2} />
                </Field>
                {qualities.length > 0 ? <QualityField qualities={qualities} /> : null}
              </div>
            </details>
            {usable.some((m) => m.paid) ? (
              <p className="text-[11px] text-muted" data-testid="subject-image-paid-note">
                A paid model is started from the Reference Studio, which shows its price first.
              </p>
            ) : null}
          </ActionForm>
        ) : (
          <p className="text-sm text-muted" data-testid="subject-image-unavailable">
            No image model is available on this server.
          </p>
        )}

        {subject.kind === "character" && sources.length > 0 ? (
          <details className="rounded border border-line p-2" data-testid="subject-image-remove-background">
            <summary className="cursor-pointer text-sm">Remove Background</summary>
            <ActionForm
              action={removeBackground}
              successMessage="Background removal queued"
              className="mt-2 flex flex-wrap items-end gap-2"
            >
              {hidden}
              <Field label="Source image" hint="The original is never changed; the cutout is a new image.">
                <select name="sourceAssetId" data-testid="remove-background-source">
                  {sources.map((s) => (
                    <option key={s.assetId} value={s.assetId}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Button type="submit" variant="primary" data-testid="remove-background-submit">
                Remove Background
              </Button>
              <p className="w-full text-[11px] text-muted">
                Cuts the subject out of a plain / studio background, keeping its original pixels (no
                generation, no upload, free). Busy backgrounds are refused for now.
              </p>
            </ActionForm>
          </details>
        ) : null}

        {preferredEditor && sources.length > 0 ? (
          <details className="rounded border border-line p-2" data-testid="subject-image-edit">
            <summary className="cursor-pointer text-sm">Edit Image</summary>
            <ActionForm action={startSubjectImage} successMessage="Edit queued" className="mt-2 space-y-2">
              {hidden}
              <input type="hidden" name="intent" value={intents[0]} />
              <p className="text-[11px] text-muted">
                The edit makes a NEW image. The source image is never changed.
              </p>
              <div className="grid gap-2 sm:grid-cols-2">
                <Field label="Source image">
                  <select name="sourceAssetId" data-testid="subject-image-edit-source">
                    {sources.map((s) => (
                      <option key={s.assetId} value={s.assetId}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Model" hint="Only models that can edit an image.">
                  <select
                    name="model"
                    data-testid="subject-image-edit-model"
                    defaultValue={`${preferredEditor.provider}/${preferredEditor.modelId}`}
                  >
                    {editors.map((m) => (
                      <option key={`${m.provider}/${m.modelId}`} value={`${m.provider}/${m.modelId}`}>
                        {m.label}
                        {m.paid ? " (paid)" : ""}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <Field label="Edit instruction">
                <textarea
                  name="instruction"
                  rows={2}
                  required
                  data-testid="subject-image-edit-instruction"
                  placeholder="e.g. change the coat to dark green; keep the face and pose"
                />
              </Field>
              <div className="flex flex-wrap items-center gap-3">
                <Button type="submit" variant="primary" data-testid="subject-image-edit-submit">
                  Edit Image
                </Button>
                {editors.some((m) => m.transparency) ? (
                  <TransparentToggle testId="subject-image-edit-transparent" />
                ) : null}
              </div>
              <details>
                <summary className="cursor-pointer text-xs text-muted">Advanced</summary>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  <Field label="Aspect ratio" hint="Blank uses the model's first option.">
                    <input name="aspectRatio" placeholder={preferredEditor.aspectRatios[0] ?? ""} />
                  </Field>
                  {qualities.length > 0 ? <QualityField qualities={qualities} /> : null}
                </div>
              </details>
            </ActionForm>
          </details>
        ) : null}

        <ul className="grid gap-3 sm:grid-cols-2" data-testid="subject-image-results">
          {props.attempts.map((v) => {
            const out = v.outputs.find((o) => o.output.role === "primary") ?? v.outputs[0];
            const settings = v.attempt.modelSettings as {
              intent?: string;
              editSourceAssetId?: string;
              backgroundRemovalSourceAssetId?: string;
              purpose?: string;
              providerOptions?: { background?: string };
            };
            const intent = String(settings.intent ?? "");
            const editedFrom = settings.editSourceAssetId ?? null;
            // Phase 5B-I3: a cutout (background removal of an existing image; nothing generated)
            const cutFrom =
              settings.purpose === "background_removal"
                ? (settings.backgroundRemovalSourceAssetId ?? null)
                : null;
            const cutSource = cutFrom ? sources.find((s) => s.assetId === cutFrom) : undefined;
            return (
              <li
                key={v.attempt.id}
                className="rounded border border-line p-2"
                data-testid="subject-image"
                data-status={v.attempt.status}
              >
                <div className="mb-1 flex items-center justify-between text-xs">
                  <span>
                    #{v.attempt.attemptNumber} ·{" "}
                    {cutFrom
                      ? "Cutout"
                      : (SUBJECT_IMAGE_INTENT_LABEL[intent as keyof typeof SUBJECT_IMAGE_INTENT_LABEL] ??
                        "Image")}{" "}
                    · {v.attempt.model}
                  </span>
                  <Badge
                    tone={
                      v.attempt.status === "succeeded"
                        ? "pass"
                        : v.attempt.status === "failed"
                          ? "fail"
                          : "neutral"
                    }
                  >
                    {v.attempt.status}
                  </Badge>
                </div>
                {editedFrom ? (
                  <p className="mb-1 text-[11px] text-muted" data-testid="subject-image-lineage">
                    Source: {sourceLabel.get(editedFrom) ?? "an earlier image"} → edit attempt #
                    {v.attempt.attemptNumber} → {out ? "this new image" : "new image (pending)"}
                  </p>
                ) : null}
                {cutFrom ? (
                  <p className="mb-1 text-[11px] text-muted" data-testid="subject-image-cutout-lineage">
                    Source: {sourceLabel.get(cutFrom) ?? "an earlier image"} → background removal #
                    {v.attempt.attemptNumber} → {out ? "this transparent cutout" : "cutout (pending)"}
                  </p>
                ) : null}
                {settings.providerOptions?.background === "transparent" ? (
                  <Badge tone="neutral">Transparent background</Badge>
                ) : null}
                {out && cutFrom ? (
                  <div className="grid grid-cols-2 gap-1" data-testid="subject-image-cutout-review">
                    <figure>
                      {cutSource?.url ? (
                        <ZoomImage
                          src={cutSource.url}
                          alt="The original picture"
                          wrapperClassName="block w-full"
                          className="w-full rounded"
                          caption="Original (unchanged)"
                        />
                      ) : (
                        <div className="text-[11px] text-muted">Original</div>
                      )}
                      <figcaption className="text-[10px] text-muted">Original (unchanged)</figcaption>
                    </figure>
                    <figure>
                      {/* checkerboard so transparency is visible */}
                      <div className="rounded bg-[length:16px_16px] bg-[conic-gradient(#ddd_25%,#fff_0_50%,#ddd_0_75%,#fff_0)]">
                        {assetUrl(out.asset) ? (
                          <ZoomImage
                            src={assetUrl(out.asset)!}
                            alt={`Cutout #${v.attempt.attemptNumber}`}
                            wrapperClassName="block w-full"
                            className="w-full rounded"
                            testId="subject-image-preview"
                            caption={`Cutout #${v.attempt.attemptNumber}`}
                          />
                        ) : null}
                      </div>
                      <figcaption className="text-[10px] text-muted">
                        Cutout (PNG with alpha) · kept as an asset
                      </figcaption>
                    </figure>
                  </div>
                ) : out && assetUrl(out.asset) ? (
                  <ZoomImage
                    src={assetUrl(out.asset)!}
                    alt={`Picture #${v.attempt.attemptNumber}`}
                    wrapperClassName="block w-full"
                    className="w-full rounded"
                    testId="subject-image-preview"
                    caption={`#${v.attempt.attemptNumber} · ${v.attempt.model}`}
                  />
                ) : null}
                {cutFrom &&
                v.attempt.status === "failed" &&
                v.job?.lastErrorCode === "matting_background_not_plain" ? (
                  <HighQualityOffer offer={props.hostedMatting} hidden={hidden} sourceAssetId={cutFrom} />
                ) : null}
                {cutFrom && v.attempt.provider === "photoroom" && out ? (
                  <Badge tone="neutral">Processed by Photoroom</Badge>
                ) : null}
                {out && v.attempt.status === "succeeded" && subject.kind === "character" && !cutFrom ? (
                  <ActionForm
                    action={removeBackground}
                    successMessage="Background removal queued"
                    className="mt-1"
                  >
                    {hidden}
                    <input type="hidden" name="sourceAssetId" value={out.asset.id} />
                    <Button type="submit" size="sm" data-testid="remove-background">
                      Remove Background
                    </Button>
                  </ActionForm>
                ) : null}
                {out && v.attempt.status === "succeeded" ? (
                  <div className="mt-2 flex flex-wrap gap-1">
                    {subject.kind === "character" ? (
                      <>
                        <ActionForm
                          action={cutFrom ? setCharacterCutout : setCanonicalIdentity}
                          successMessage={cutFrom ? "Cutout set" : "Front view and canonical identity set"}
                          className="flex gap-1"
                          confirmMessage={
                            cutFrom
                              ? undefined
                              : "Use this picture as the front view? The front view is the canonical identity, sent with every shot. A front view already in the set is replaced and stays in your pictures."
                          }
                        >
                          <input type="hidden" name="projectSlug" value={props.projectSlug} />
                          <input type="hidden" name="characterId" value={subject.id} />
                          <input type="hidden" name="attemptId" value={v.attempt.id} />
                          {cutFrom ? null : <input type="hidden" name="confirmReplace" value="1" />}
                          <Button
                            type="submit"
                            size="sm"
                            data-testid={cutFrom ? "use-as-cutout" : "use-as-canonical"}
                          >
                            {cutFrom ? "Use as Cutout" : "Use as front view (canonical)"}
                          </Button>
                        </ActionForm>
                        <ActionForm
                          action={saveAsCharacterReference}
                          successMessage="Character reference set"
                          className="flex gap-1"
                        >
                          <input type="hidden" name="projectSlug" value={props.projectSlug} />
                          <input type="hidden" name="characterId" value={subject.id} />
                          <input type="hidden" name="attemptId" value={v.attempt.id} />
                          <select name="slot" defaultValue="front" aria-label="Reference slot">
                            {IDENTITY_SLOTS.map((s) => (
                              <option key={s} value={s}>
                                {s.replace("_", " ")}
                              </option>
                            ))}
                          </select>
                          <Button type="submit" size="sm" data-testid="use-as-character-reference">
                            Use as Character Reference
                          </Button>
                        </ActionForm>
                        {subject.looks.length > 0 ? (
                          <ActionForm
                            action={saveAsLookReference}
                            successMessage="Added to the Look"
                            className="flex gap-1"
                          >
                            <input type="hidden" name="projectSlug" value={props.projectSlug} />
                            <input type="hidden" name="attemptId" value={v.attempt.id} />
                            <select name="lookId" aria-label="Look">
                              {subject.looks.map((l) => (
                                <option key={l.id} value={l.id}>
                                  {l.name}
                                </option>
                              ))}
                            </select>
                            <Button type="submit" size="sm" data-testid="use-as-look">
                              Use as Look
                            </Button>
                          </ActionForm>
                        ) : null}
                      </>
                    ) : (
                      <ActionForm
                        action={saveAsLocationReference}
                        successMessage="Added to the Location's references"
                      >
                        <input type="hidden" name="projectSlug" value={props.projectSlug} />
                        <input type="hidden" name="locationId" value={subject.id} />
                        <input type="hidden" name="attemptId" value={v.attempt.id} />
                        <Button type="submit" size="sm" data-testid="use-as-location-reference">
                          Use as Location Reference
                        </Button>
                      </ActionForm>
                    )}
                    {subject.kind === "location" ? (
                      <ActionForm action={setCanonicalLocation} successMessage="Canonical appearance set">
                        <input type="hidden" name="projectSlug" value={props.projectSlug} />
                        <input type="hidden" name="locationId" value={subject.id} />
                        <input type="hidden" name="attemptId" value={v.attempt.id} />
                        <Button type="submit" size="sm" data-testid="use-as-canonical-location">
                          Use as Canonical
                        </Button>
                      </ActionForm>
                    ) : null}
                    {subject.kind === "location" ? (
                      <ActionForm
                        action={saveAsLocationView}
                        successMessage="Location View saved"
                        className="flex gap-1"
                      >
                        <input type="hidden" name="projectSlug" value={props.projectSlug} />
                        <input type="hidden" name="locationId" value={subject.id} />
                        <input type="hidden" name="attemptId" value={v.attempt.id} />
                        <input
                          name="lv_name"
                          aria-label="View name"
                          placeholder="Entrance → elevators"
                          required
                          className="w-36"
                        />
                        <select
                          name="lv_kind"
                          aria-label="View kind"
                          defaultValue={intent === "establishing_view" ? "establishing" : "custom"}
                        >
                          {LOCATION_VIEW_KINDS.map((k) => (
                            <option key={k} value={k}>
                              {LOCATION_VIEW_KIND_LABEL[k]}
                            </option>
                          ))}
                        </select>
                        <Button type="submit" size="sm" data-testid="use-as-location-view">
                          Use as Location View
                        </Button>
                      </ActionForm>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
    </Panel>
  );
}

/** Phase 5B-I2: the simple transparency option. Refused by the server for a model without native transparency. */
function TransparentToggle({ testId }: { testId: string }) {
  return (
    <label className="flex items-center gap-1 text-xs">
      <input type="checkbox" name="transparent" value="1" data-testid={testId} />
      Transparent background
    </label>
  );
}

function QualityField({ qualities }: { qualities: string[] }) {
  return (
    <Field label="Quality" hint="Blank uses Prism's default for the model.">
      <select name="quality" defaultValue="">
        <option value="">Default</option>
        {qualities.map((q) => (
          <option key={q} value={q}>
            {q}
          </option>
        ))}
      </select>
    </Field>
  );
}

/**
 * Phase 5B-I3b: shown only after the LOCAL engine refused a complex background. Nothing is sent anywhere until the
 * creator presses the button; the price is the provider's configured price, confirmed back to the server.
 */
function HighQualityOffer({
  offer,
  hidden,
  sourceAssetId,
}: {
  offer: HostedMattingOffer | undefined;
  hidden: React.ReactNode;
  sourceAssetId: string;
}) {
  const price = offer?.usdPerImage != null ? priceText(offer.usdPerImage) : null;
  return (
    <div className="mt-1 space-y-1 rounded border border-line p-2" data-testid="high-quality-offer">
      <p className="text-[12px]">This image has a complex background.</p>
      {offer?.available && price ? (
        <ActionForm
          action={removeBackground}
          successMessage="High Quality Removal queued"
          className="space-y-1"
        >
          {hidden}
          <input type="hidden" name="sourceAssetId" value={sourceAssetId} />
          <input type="hidden" name="quality" value="high" />
          <input type="hidden" name="confirmedTotalUsd" value={String(offer.usdPerImage)} />
          <Button type="submit" size="sm" variant="primary" data-testid="high-quality-removal">
            High Quality Removal — {price}
          </Button>
          <p className="text-[11px] text-muted" data-testid="high-quality-privacy">
            {offer.privacyShort}
          </p>
          <details className="text-[11px] text-muted">
            <summary className="cursor-pointer">Details</summary>
            <ul className="mt-1 list-disc pl-4">
              {offer.privacyDetails.map((d) => (
                <li key={d}>{d}</li>
              ))}
            </ul>
          </details>
        </ActionForm>
      ) : (
        <p className="text-[11px] text-muted" data-testid="high-quality-unavailable">
          High Quality Removal is not set up on this server.
        </p>
      )}
    </div>
  );
}
