import "server-only";
import { actorViewOf, canonicalViews, isBorrowed, isFromActor, lentViewOf } from "@/domain/character-library";
import { visualRoleOf } from "@/domain/visual-bible";
import {
  CHARACTER_PRESETS,
  preferredFormat,
  REFERENCE_SET_VIEWS,
} from "@/domain/generation/reference-studio";
import { REFERENCE_PHOTOS_BEST, REFERENCE_PLAN_MODEL } from "@/domain/generation/reference-plan";
import { referenceOrigin } from "@/domain/generation/reference-integrity";
import { isOffered } from "@/domain/generation/models/offered";
import type { Character, ProjectData } from "@/domain/schemas";
import { prepareSubjectImage } from "@/generation/subject-submission";
import type { GenerationRequest } from "@/domain/generation/schemas";
import { UserFacingError } from "./action-result";
import { getGenerationConfig, getRegistry } from "./generation";
import { readSubjectImageForm } from "./reference-request";
import { subjectImageAssetIds } from "./subject-image-sources";

/**
 * Making a Character's reference views from its page: one view, or every view still missing, each priced EXACTLY as
 * the Reference Studio prices it (the same preparation as the submission), so the total shown is the total confirmed
 * and charged. Each view starts from the creator's own photos (up to 8); without photos, from the front view once it
 * exists; with neither, from the written description alone.
 */

export interface ViewQuote {
  id: string;
  label: string;
  intent: string;
  /** Prism's cost for this view (null: unknown or not possible, see `problem`) */
  costUsd: number | null;
  problem: string | null;
}

export interface ViewsQuote {
  model: string;
  modelLabel: string;
  paid: boolean;
  /** what every view starts from */
  startsFrom: "photos" | "front" | "description";
  startAssetIds: string[];
  /** an animated Character starting from the real Character's photos: that Character's name (null otherwise) */
  likenessFrom: string | null;
  /** the art style the views are drawn in (empty: as photographs) */
  artStyle: string;
  /** the views made by redrawing the matching view of the Actor that plays this Character, in its art style */
  restyled: string[];
  /** whose views those are: the Character it was made from (its name), or null for the Actor playing it */
  restyledFrom: string | null;
  /** a view of this Character already made in its style, that the next views match (false: the first one sets it) */
  hasStyleAnchor: boolean;
  /** none of its own yet: the character of the story in the same style whose look its first view matches (or null) */
  castStyleFrom: string | null;
  views: ViewQuote[];
  /** the views still to make, and their total (Prism's cost; null when any is unknown) */
  missing: string[];
  totalUsd: number | null;
}

/**
 * The creator's own photos of this Character, then the front view; only pictures that are really stored and are this
 * Character's own (what a generation may start from), so a slot holding a placeholder is never sent.
 */
async function startingImages(
  data: ProjectData,
  character: Character,
): Promise<{ photos: string[]; front: string | null; from: string | null }> {
  const mine = await ownStartingImages(data, character);
  if ((mine.photos.length && !mine.viewsOnly) || mine.front) return { ...mine, from: null };
  // an animated Character made from a real one, with no pictures of its own yet: the real one's photos show who it is
  // (or its front view when it has no photos)
  const source = character.likenessFromId
    ? data.characters.find((c) => c.id === character.likenessFromId && !c.trashedAt)
    : undefined;
  if (!source) return { ...mine, from: null };
  const theirs = await ownStartingImages(data, source);
  // the real one's photos show who it is; with none, the views it borrowed from them (or the real one's front view)
  const photos =
    theirs.photos.length && !theirs.viewsOnly
      ? theirs.photos
      : mine.photos.length
        ? mine.photos
        : theirs.front
          ? [theirs.front]
          : theirs.photos;
  return { photos, front: null, from: photos.length ? source.name : null };
}

async function ownStartingImages(data: ProjectData, character: Character) {
  const own = await subjectImageAssetIds(
    data,
    { kind: "character", characterId: character.id },
    { startInlineWorker: false },
  );
  const assets = new Map(data.assets.map((a) => [a.id, a]));
  const refs = data.identityRefs.filter(
    (r) => r.characterId === character.id && r.assetId && own.has(r.assetId),
  );
  const lent = (r: (typeof refs)[number]) => isFromActor(r) || isBorrowed(r);
  // the creator's own photos (a lent picture is never one of them, whatever its origin)
  const uploaded = refs
    .filter((r) => !lent(r) && referenceOrigin(assets.get(r.assetId!)) === "uploaded")
    .map((r) => r.assetId!);
  // one view each, lent by the Actor or borrowed from the Character this one was made from (its locked references)
  const actorViews = REFERENCE_SET_VIEWS.flatMap((v) => {
    const r =
      refs.find((x) => isBorrowed(x) && lentViewOf(x) === v.id) ??
      refs.find((x) => isFromActor(x) && actorViewOf(x) === v.id);
    return r ? [r.assetId!] : [];
  });
  const lentPhotos = refs.filter((r) => isFromActor(r) && !actorViewOf(r)).map((r) => r.assetId!);
  // the same picture lent twice (or copied before) counts once
  const seen = new Set<string>();
  const unique = (ids: string[]) =>
    ids.filter((id) => {
      const key = assets.get(id)?.checksum ?? id;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  // with the Actor's (or the source Character's) views, those are the references; otherwise the photos
  const photos = unique(
    actorViews.length ? [...uploaded, ...actorViews] : [...uploaded, ...lentPhotos],
  ).slice(0, REFERENCE_PHOTOS_BEST[1]);
  const front = refs.find((r) => r.slot === "front")?.assetId ?? null;
  return { photos, front, viewsOnly: !uploaded.length && (actorViews.length > 0 || !lentPhotos.length) };
}

/**
 * The Actor's view this view of a Character drawn in an art style is made from: the copy of the Actor's matching view
 * (its pose, angle and framing), restyled. Null when the Character has no art style or the Actor lent no such view.
 */
function actorViewFor(data: ProjectData, character: Character, viewId: string): string | null {
  if (!(character.artStyle ?? "").trim()) return null;
  const lent = data.identityRefs.filter((r) => r.characterId === character.id && r.assetId);
  // the Character it was made from first (the one chosen for it), then the Actor playing it
  const ref =
    lent.find((r) => isBorrowed(r) && lentViewOf(r) === viewId) ??
    lent.find((r) => isFromActor(r) && actorViewOf(r) === viewId);
  const asset = ref ? data.assets.find((a) => a.id === ref.assetId) : undefined;
  return asset?.objectPath && asset.checksum ? asset.id : null;
}

/** The instruction that restyles an Actor's view into a Character's view (with the sheet's appearance notes). */
function restyleInstruction(style: string, notes = ""): string {
  const written = notes.trim().slice(0, 600);
  return `Redraw this picture as ${style}: a stylised illustration in that style, not a photograph. Keep the same person (their recognisable face, eyes, skin tone and build), the same pose, angle and framing, and the plain white background.${written ? ` This character's own appearance notes decide the clothing and hair styling (where they say nothing about them, keep the picture's): ${written}` : " Keep the clothing and hair."}`;
}

/** The same art style, however it was typed ("Slam Dunk style" and "slam dunk style."). */
const sameStyle = (a: string | null | undefined, b: string | null | undefined) => {
  const norm = (x: string | null | undefined) =>
    (x ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  return !!norm(a) && norm(a) === norm(b);
};

/**
 * Another character of the same story drawn in the same art style, whose own picture shows that style to a Character
 * with none of its own in it yet (the cast then looks drawn by the same hand): its canonical identity, else its front,
 * else its first view. Only its own pictures, never ones lent to it. Null when no other character has one.
 */
function castStyleFor(data: ProjectData, character: Character): { assetId: string; name: string } | null {
  const style = (character.artStyle ?? "").trim();
  if (!style) return null;
  for (const other of data.characters) {
    if (other.id === character.id || other.trashedAt || !sameStyle(other.artStyle, style)) continue;
    const assetId = styleAnchorFor(data, other, "");
    if (assetId) return { assetId, name: other.name };
  }
  return null;
}

/**
 * A picture of this Character already made in its own style, for the next view to match: its canonical identity, else
 * its front view, else the first of its other views (whichever was made first: creators start where they like). Its
 * own only: never a picture lent by its Actor or borrowed from another Character. Null when it has none yet.
 */
function styleAnchorFor(data: ProjectData, character: Character, viewId: string): string | null {
  const own = data.identityRefs.filter(
    (r) => r.characterId === character.id && r.assetId && !isFromActor(r) && !isBorrowed(r),
  );
  const stored = (id: string | null | undefined) => {
    const a = id ? data.assets.find((x) => x.id === id) : undefined;
    return !!a?.objectPath && !!a.checksum;
  };
  const canonical = own.find((r) => visualRoleOf(r) === "canonical")?.assetId;
  if (stored(canonical)) return canonical!;
  const views = canonicalViews(data, character.id).filter((v) => v.view !== viewId);
  return views.find((v) => v.view === "front")?.assetId ?? views[0]?.assetId ?? null;
}

/**
 * The price of a request with `extra` more reference pictures than it has now (pictures that do not exist yet), and a
 * generous allowance for the words that come with them: an upper bound, so what is confirmed always covers what is
 * charged. Engines priced per picture regardless of references come out the same.
 */
function upperBound(
  request: Record<string, unknown>,
  extra: number,
  model: NonNullable<ReturnType<typeof modelOf>>,
) {
  const adapter = getRegistry().adapter(model.provider);
  if (!adapter) return null;
  const r = request as unknown as GenerationRequest;
  const refs = r.references ?? [];
  const padded = {
    ...r,
    modality: "image_to_image",
    references: [
      ...refs,
      ...Array.from({ length: extra }, (_, i) => ({ ...(refs[0] ?? {}), assetId: `not-yet-${i}` })),
    ],
    prompt: { ...r.prompt, positive: `${r.prompt.positive}\n${"x".repeat(1_500)}` },
  } as GenerationRequest;
  return adapter.estimateCost(padded, model).amount;
}

/** What the right profile is told when it is sent the left profile. */
export const RIGHT_FROM_LEFT =
  "Make the right profile the mirror image of the left profile reference picture: the same pose, head angle, height in the frame, crop, lighting, clothing and expression, with the person facing the RIGHT edge of the picture instead.";

/** The left profile in the reference set (a stored picture of this Character), or null. */
async function leftProfileOf(data: ProjectData, character: Character): Promise<string | null> {
  const own = await subjectImageAssetIds(
    data,
    { kind: "character", characterId: character.id },
    { startInlineWorker: false },
  );
  const ref = data.identityRefs.find(
    (r) => r.characterId === character.id && r.slot === "profile" && !!r.assetId && own.has(r.assetId),
  );
  return ref?.assetId ?? null;
}

/** True when the creator has their own photos of this Character (every view is then made from them). */
export async function hasOwnPhotos(data: ProjectData, character: Character): Promise<boolean> {
  return (await startingImages(data, character)).photos.length > 0;
}

/** The request a view would send, prepared exactly as the submission prepares it. */
async function prepareView(
  data: ProjectData,
  character: Character,
  intent: string,
  startAssetIds: string[],
  model: string,
  userId: string | null,
  key: string,
  direction = "",
  /** restyle one picture (an Actor's view) into this view, instead of starting from `startAssetIds` */
  restyle: {
    sourceAssetId: string;
    instruction: string;
    styleAssetIds?: string[];
    castStyleAssetIds?: string[];
  } | null = null,
) {
  const f = new FormData();
  if (direction) f.set("direction", direction);
  f.set("subjectKind", "character");
  f.set("subjectId", character.id);
  f.set("intent", intent);
  f.set("model", model);
  f.set("sources", "chosen");
  if (restyle) {
    f.set("sourceAssetId", restyle.sourceAssetId);
    f.set("instruction", restyle.instruction);
    for (const id of restyle.styleAssetIds ?? []) f.append("styleAssetId", id);
    for (const id of restyle.castStyleAssetIds ?? []) f.append("castStyleAssetId", id);
  } else for (const id of startAssetIds) f.append("startAssetId", id);
  // a view is a tall picture (a full body must fit head to shoes): the preset's preferred shape the engine offers,
  // never the engine's own first one (which can be a wide 21:9)
  const ratio = preferredFormat(
    CHARACTER_PRESETS.find((p) => p.intent === intent)?.ratios ?? ["2:3", "3:4", "9:16", "1:1"],
    modelOf(model)?.capabilities.image?.aspectRatios ?? [],
  );
  if (ratio) f.set("aspectRatio", ratio);
  const req = await readSubjectImageForm(f, data, { startInlineWorker: false });
  const registry = getRegistry();
  return {
    registry,
    req,
    prepared: prepareSubjectImage({
      data,
      input: { subject: req.subject, direction: req.direction, sourceAssetIds: req.sourceAssetIds },
      registry,
      provider: req.provider,
      modelId: req.modelId,
      aspectRatio: req.aspectRatio,
      userId,
      idempotencyKey: key,
      config: getGenerationConfig(),
      edit: req.edit,
      options: req.options,
    }),
  };
}

/** The model Prism suggests for reference views, as "provider/modelId". */
export const SUGGESTED_VIEWS_MODEL = `${REFERENCE_PLAN_MODEL.provider}/${REFERENCE_PLAN_MODEL.modelId}`;

/** "provider/modelId" → the registry's model (null when it is not a model of this deployment). */
function modelOf(model: string) {
  const at = model.indexOf("/");
  if (at <= 0 || !isOffered(model.slice(0, at), model.slice(at + 1))) return null;
  return getRegistry().model(model.slice(0, at), model.slice(at + 1)) ?? null;
}

export async function quoteReferenceViews(
  data: ProjectData,
  character: Character,
  done: ReadonlySet<string>,
  userId: string | null,
  /** the engine the creator chose ("provider/modelId"); Prism's suggestion when not given */
  model: string = SUGGESTED_VIEWS_MODEL,
): Promise<ViewsQuote> {
  const registry = getRegistry();
  const m = modelOf(model);
  const { photos, front, from } = await startingImages(data, character);
  const left = await leftProfileOf(data, character);
  const views: ViewQuote[] = [];
  for (const v of REFERENCE_SET_VIEWS) {
    try {
      // priced exactly as it is made (the same preparation); a picture it will be sent that does not exist yet (the
      // front view it is made from, the left profile the right one mirrors) is priced as an upper bound
      const { prepared } = await prepareReferenceView(data, character, v.id, userId, "quote-only", model);
      const notYet =
        (!photos.length && !front && v.id !== "front" ? 1 : 0) + (v.id === "right_profile" && !left ? 1 : 0);
      const cost = prepared.ok
        ? m && registry.billsMoney(m)
          ? notYet
            ? upperBound(prepared.input.attempt.request ?? {}, notYet, m)
            : prepared.estimate.amount
          : 0
        : null;
      views.push({
        id: v.id,
        label: v.label,
        intent: v.intent,
        costUsd: cost,
        problem: prepared.ok ? null : (prepared.reasons[0] ?? "This view cannot be made right now."),
      });
    } catch (err) {
      views.push({
        id: v.id,
        label: v.label,
        intent: v.intent,
        costUsd: null,
        problem: err instanceof UserFacingError ? err.message : "This view cannot be priced right now.",
      });
    }
  }
  const missing = views.filter((v) => !done.has(v.id)).map((v) => v.id);
  const todo = views.filter((v) => missing.includes(v.id));
  const totalUsd = todo.some((v) => v.costUsd == null)
    ? null
    : Math.round(todo.reduce((s, v) => s + v.costUsd!, 0) * 10_000) / 10_000;
  return {
    model,
    modelLabel: m?.displayName ?? "",
    paid: !!m && registry.billsMoney(m),
    startsFrom: photos.length ? "photos" : front ? "front" : "description",
    startAssetIds: photos.length ? photos : front ? [front] : [],
    likenessFrom: from,
    artStyle: (character.artStyle ?? "").trim(),
    restyled: REFERENCE_SET_VIEWS.filter((v) => actorViewFor(data, character, v.id)).map((v) => v.id),
    hasStyleAnchor: !!styleAnchorFor(data, character, ""),
    castStyleFrom: styleAnchorFor(data, character, "") ? null : (castStyleFor(data, character)?.name ?? null),
    restyledFrom: (() => {
      const id = (
        data.identityRefs.find((r) => r.characterId === character.id && isBorrowed(r))?.metadata as
          { fromCharacter?: { characterId?: string } } | undefined
      )?.fromCharacter?.characterId;
      return id ? (data.characters.find((c) => c.id === id)?.name ?? null) : null;
    })(),
    views,
    missing,
    totalUsd,
  };
}

/** The prepared submission for one view (what `makeReferenceViews` creates), its cost recomputed now. */
export async function prepareReferenceView(
  data: ProjectData,
  character: Character,
  viewId: string,
  userId: string | null,
  key: string,
  model: string = SUGGESTED_VIEWS_MODEL,
  /** made together with a new front view: start from that front picture (this Character's own take) */
  fromFrontAssetId: string | null = null,
  /** for the right profile: the left profile picture it mirrors (made in the same run, or in the set) */
  fromLeftAssetId: string | null = null,
) {
  const v = REFERENCE_SET_VIEWS.find((x) => x.id === viewId);
  if (!v) throw new UserFacingError("Choose one of the reference views.");
  if (!modelOf(model)) throw new UserFacingError("Choose an engine for the views.");
  const { photos, front } = await startingImages(data, character);
  // drawn in an art style and played by an Actor with this view: the Actor's view, redrawn in the style (its pose,
  // angle and framing kept); an engine that cannot edit is sent it first, then the photos
  const actorView = actorViewFor(data, character, v.id);
  if (actorView) {
    const canEdit = !!modelOf(model)?.capabilities.image?.editing;
    // the look to match: a view of this Character already made in its style (a front made in the same run, else its
    // canonical, else whichever of its views exists, in whatever order they were made). None yet: the first view sets it
    const anchor = fromFrontAssetId ?? styleAnchorFor(data, character, v.id);
    const match = anchor && anchor !== actorView ? anchor : null;
    // nothing of its own in its style yet: another character of the story in the same style shows the style (only)
    const cast = match ? null : castStyleFor(data, character);
    const { prepared, registry, req } = await prepareView(
      data,
      character,
      v.intent,
      canEdit
        ? []
        : [
            actorView,
            ...(match ? [match] : cast ? [cast.assetId] : []),
            ...photos.filter((p) => p !== actorView && p !== match && p !== cast?.assetId),
          ],
      model,
      userId,
      key,
      canEdit
        ? ""
        : `Redraw the first image (the same view) in this style, keeping its pose, angle and framing.${match ? ` The second image is ${character.name} already drawn in this style: match its drawing style, line work, colours and the way the face and hair are drawn.` : cast ? ` The second image is ${cast.name}, a different character from the same story already drawn in this style: match only its drawing style, line work, colours and shading; take nothing else from it (not the face, hair, body or clothing).` : ""}`,
      canEdit
        ? {
            sourceAssetId: actorView,
            instruction: restyleInstruction(character.artStyle!.trim(), character.physicalDescription),
            ...(match ? { styleAssetIds: [match] } : {}),
            ...(cast ? { castStyleAssetIds: [cast.assetId] } : {}),
          }
        : null,
    );
    const m = registry.model(req.provider, req.modelId);
    return { view: v, prepared, paid: !!m && registry.billsMoney(m) };
  }
  const start = photos.length
    ? photos
    : v.id === "front"
      ? []
      : fromFrontAssetId
        ? [fromFrontAssetId]
        : front
          ? [front]
          : [];
  // the right profile mirrors the left one: it is sent the left profile too, and told to match it, so the two are a pair
  const left = v.id === "right_profile" ? (fromLeftAssetId ?? (await leftProfileOf(data, character))) : null;
  const { prepared, registry, req } = await prepareView(
    data,
    character,
    v.intent,
    left ? [...start, left] : start,
    model,
    userId,
    key,
    left ? RIGHT_FROM_LEFT : "",
  );
  const m = registry.model(req.provider, req.modelId);
  return { view: v, prepared, paid: !!m && registry.billsMoney(m) };
}
