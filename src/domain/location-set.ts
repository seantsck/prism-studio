import type { LocationImageIntent } from "./generation/subject-image";
import { locationBibleOf } from "./location-visual-bible";
import type { Location, ProjectData } from "./schemas";

/**
 * A Location's pictures, decided by its script: the scenes set there say which areas of the place are seen, at what
 * times of day, and whether people talk face to face there. Made in one go from its page (like a Character's
 * reference views): the main view first, then every other picture FROM it, so each shows the same place. Each finished
 * picture goes straight into the Location's Visual Bible when its place there is empty.
 *
 *   main          always: the place as most of its scenes see it (inside or outside, as they are)
 *   establishing  where an episode opens, or a place outside seen in several scenes
 *   area:<name>   each part of the place a scene heading names ("COASTAL HIGH SCHOOL COURTYARD", "… - GYM ENTRANCE - …")
 *   time:<light>  each light the scenes need other than ordinary daylight (morning, late afternoon, dusk, evening, night)
 *   reverse       where people talk to each other (two or more speak in one scene): the opposite direction
 */
export type LocationSetViewId = string;

export interface LocationSetView {
  id: LocationSetViewId;
  kind: "main" | "establishing" | "area" | "time" | "reverse";
  label: string;
  /** why the script needs it: "Scenes 1.12, 1.21" */
  why: string;
  /** what the script needs (ticked to start); otherwise it would help, but a picture from the main view does the job */
  needed: boolean;
  intent: LocationImageIntent;
  direction: string;
  presetValue?: string;
  /** where it is kept in the Visual Bible (the main view is the canonical appearance) */
  slot: { role: "canonical" } | { role: "establishing" | "variant"; label: string };
}

/** The key every picture made from the plan is submitted with: `locset-<batch>-<view>` (the view's id, made safe). */
export const LOCATION_SET_KEY_PREFIX = "locset-";
const safe = (id: string) => id.replace(/[^a-z0-9]+/gi, "_").slice(0, 40);
export const locationSetKey = (batch: string, view: LocationSetViewId) =>
  `${LOCATION_SET_KEY_PREFIX}${batch.replace(/[^a-z0-9]/gi, "").slice(0, 16)}-${safe(view)}`;
/** The view a submission key was made for (made safe), or null for anything else. */
export function locationSetViewOfKey(key: string | null | undefined): string | null {
  if (!key?.startsWith(LOCATION_SET_KEY_PREFIX)) return null;
  const rest = key.slice(LOCATION_SET_KEY_PREFIX.length);
  // the view comes after the last dash (a view's safe id never has one; a batch id made before may)
  const at = rest.lastIndexOf("-");
  return at > 0 ? rest.slice(at + 1) : null;
}
/** Does this submission key belong to this view? */
export const isKeyOfView = (key: string | null | undefined, view: LocationSetViewId) =>
  locationSetViewOfKey(key) === safe(view);

/** The label a reverse angle is kept under among the Location's establishing views. */
export const REVERSE_LABEL = "reverse angle";

const TIME_WORD =
  /\b(MORNING|AFTERNOON|EVENING|NIGHT|DAY|DUSK|DAWN|NOON|MIDDAY|MIDNIGHT|SUNSET|SUNRISE|LUNCHTIME|LATER|CONTINUOUS|SAME|TWILIGHT|GOLDEN HOUR)\b/;

/** A heading's parts: the place, the areas named after it, and its time ("" when none). */
export function headingParts(slugline: string): { place: string; areas: string[]; time: string } {
  const rest = slugline
    .replace(/[’‘]/g, "'")
    .replace(/^\s*(INT\.?\/EXT|INT|EXT|I\/E)[.\s]+/i, "")
    .trim()
    .toUpperCase();
  const parts = rest
    .split(/\s+[-–—]\s+/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const place = parts[0] ?? "";
  const last = parts.length > 1 ? parts[parts.length - 1]! : "";
  const time = last && TIME_WORD.test(last) ? last : "";
  const areas = parts.slice(1, time ? -1 : undefined);
  return { place, areas, time };
}

/** The light a time of day needs, or "" for ordinary daylight / a continuation (the main view covers those). */
export function lightOf(time: string): string {
  const t = time.toUpperCase();
  if (/NIGHT|MIDNIGHT/.test(t)) return "night";
  if (/DUSK|SUNSET|TWILIGHT|EARLY EVENING/.test(t)) return "dusk";
  if (/EVENING/.test(t)) return "evening";
  if (/LATE AFTERNOON|GOLDEN HOUR/.test(t)) return "late afternoon";
  if (/DAWN|SUNRISE/.test(t)) return "dawn";
  if (/MORNING/.test(t) && !/LATE MORNING/.test(t)) return "morning";
  return "";
}

const titleCase = (s: string) =>
  s.toLowerCase().replace(/(^|\s)([a-z])/g, (_m, sp: string, c: string) => sp + c.toUpperCase());
const sceneRef = (ep: number | undefined, scene: string) => (ep != null ? `${ep}.${scene}` : scene);
const why = (refs: string[]) =>
  `Scene${refs.length === 1 ? "" : "s"} ${refs.slice(0, 6).join(", ")}${refs.length > 6 ? ` and ${refs.length - 6} more` : ""}`;
const LIGHT_ORDER = ["dawn", "morning", "late afternoon", "dusk", "evening", "night"];

/** Inside or outside, as most of its scenes say (inside when none does). */
export function locationIntExt(data: Pick<ProjectData, "scenes">, locationId: string): "INT" | "EXT" {
  let int = 0;
  let ext = 0;
  for (const s of data.scenes)
    if (s.locationId === locationId) {
      if (s.intExt === "EXT") ext++;
      else int++;
    }
  return ext > int ? "EXT" : "INT";
}

/** The pictures this Location's scenes need, in the order they are made (the main view first). */
export function locationPlan(
  data: Pick<ProjectData, "scenes" | "episodes" | "dialogueLines">,
  location: Pick<Location, "id" | "name">,
): LocationSetView[] {
  const episodeNo = new Map(data.episodes.map((e) => [e.id, e.number]));
  const scenes = data.scenes
    .filter((s) => s.locationId === location.id)
    .sort(
      (a, b) => (episodeNo.get(a.episodeId) ?? 0) - (episodeNo.get(b.episodeId) ?? 0) || a.order - b.order,
    );
  const ref = (s: (typeof scenes)[number]) => sceneRef(episodeNo.get(s.episodeId), s.sceneNumber);
  const ext = locationIntExt(data, location.id) === "EXT";
  const name = location.name.toUpperCase();
  const views: LocationSetView[] = [
    {
      id: "main",
      kind: "main",
      label: "Main view",
      why: scenes.length
        ? `The place itself (${scenes.length} scene${scenes.length === 1 ? "" : "s"})`
        : "The place itself",
      needed: true,
      intent: ext ? "exterior_view" : "interior_view",
      direction: "",
      slot: { role: "canonical" },
    },
  ];
  // an episode opens here, or a place outside seen in several scenes: how the audience first sees it
  const firstOrder = new Map<string, number>();
  for (const s of data.scenes)
    firstOrder.set(s.episodeId, Math.min(firstOrder.get(s.episodeId) ?? Infinity, s.order));
  const opens = scenes.filter((s) => firstOrder.get(s.episodeId) === s.order);
  if (opens.length || (ext && scenes.length >= 3))
    views.push({
      id: "establishing",
      kind: "establishing",
      label: "Establishing view",
      why: opens.length
        ? `${opens.length === 1 ? "An episode opens" : `${opens.length} episodes open`} here (${opens.map(ref).join(", ")})`
        : why(scenes.map(ref)),
      needed: opens.length > 0,
      intent: "establishing_view",
      direction: "",
      slot: { role: "establishing", label: "wide" },
    });
  // the parts of the place the headings name
  const areas = new Map<string, string[]>();
  for (const s of scenes) {
    const { place, areas: named } = headingParts(s.slugline);
    const extra = place.startsWith(`${name} `) ? place.slice(name.length + 1) : "";
    // "COASTAL HIGH SCHOOL - GYMNASIUM" set in "Coastal High School Gym": the part named is the place itself
    const own = name.startsWith(`${place} `) ? name.slice(place.length + 1) : "";
    const itself = (a: string) => !!own && (a === own || a.startsWith(own) || own.startsWith(a));
    for (const a of [extra, ...named].filter((x) => x && !itself(x))) {
      const key = a.toLowerCase();
      areas.set(key, [...(areas.get(key) ?? []), ref(s)]);
    }
  }
  for (const [area, refs] of areas)
    views.push({
      id: `area:${area}`,
      kind: "area",
      label: titleCase(area),
      why: why([...new Set(refs)]),
      needed: true,
      intent: ext ? "exterior_view" : "interior_view",
      direction: `Show the ${area} of this place, from a camera position in or facing the ${area}: a different view from the reference picture, not its composition.`,
      slot: { role: "establishing", label: area },
    });
  // the light the scenes need, beyond ordinary daylight
  const lights = new Map<string, string[]>();
  for (const s of scenes) {
    const light = lightOf(headingParts(s.slugline).time || s.timeOfDay);
    if (light) lights.set(light, [...(lights.get(light) ?? []), ref(s)]);
  }
  for (const light of LIGHT_ORDER.filter((l) => lights.has(l)))
    views.push({
      id: `time:${light}`,
      kind: "time",
      label: titleCase(light),
      why: why(lights.get(light)!),
      // one scene in this light: the main view, relit for its Shots, does the job
      needed: lights.get(light)!.length >= 2,
      intent: "time_variant",
      direction: "",
      presetValue: light,
      slot: { role: "variant", label: light },
    });
  // people talk to each other here: the other direction of the conversation
  const talk = scenes.filter(
    (s) =>
      new Set(
        data.dialogueLines.filter((l) => l.sceneId === s.id).map((l) => l.characterId ?? l.speakerLabel),
      ).size >= 2,
  );
  if (talk.length)
    views.push({
      id: "reverse",
      kind: "reverse",
      label: "Reverse angle",
      why: `People talk face to face here (${why(talk.map(ref)).toLowerCase()})`,
      // a conversation or two: the main view covers it; many: the other direction is worth its own picture
      needed: talk.length >= 3,
      intent: "alternate_angle",
      direction: "",
      slot: { role: "establishing", label: REVERSE_LABEL },
    });
  return views;
}

/** The picture already in the Location's Visual Bible for each planned view (asset id), or nothing. */
export function locationSetSlots(
  location: Location,
  plan: readonly LocationSetView[],
): Record<string, string | null> {
  const bible = locationBibleOf(location);
  const out: Record<string, string | null> = {};
  for (const v of plan) {
    const slot = v.slot;
    out[v.id] =
      slot.role === "canonical"
        ? (bible.canonicalAssetId ?? null)
        : (bible.entries.find(
            (e) => e.role === slot.role && e.label.toLowerCase() === slot.label.toLowerCase(),
          )?.assetId ?? null);
  }
  return out;
}

/** The Visual Bible with one view's picture set (or cleared, with `assetId` null). */
export function withSlot(location: Location, view: LocationSetView, assetId: string | null) {
  const bible = locationBibleOf(location);
  const slot = view.slot;
  if (slot.role === "canonical") return { ...bible, canonicalAssetId: assetId };
  const rest = bible.entries.filter(
    (e) => !(e.role === slot.role && e.label.toLowerCase() === slot.label.toLowerCase()),
  );
  return {
    ...bible,
    canonicalAssetId: bible.canonicalAssetId ?? null,
    entries: assetId ? [...rest, { assetId, role: slot.role, label: slot.label }] : rest,
  };
}

/** Scenes placed here whose heading names a part that is another of the project's Locations ("… - GYMNASIUM - …"). */
export function misplacedScenes(
  data: Pick<ProjectData, "scenes" | "episodes" | "locations">,
  location: Pick<Location, "id" | "name">,
): Array<{ toId: string; toName: string; area: string; sceneIds: string[]; refs: string[] }> {
  const name = location.name.toUpperCase();
  const episodeNo = new Map(data.episodes.map((e) => [e.id, e.number]));
  const others = data.locations
    .filter((l) => l.id !== location.id && !l.trashedAt && l.name.toUpperCase().startsWith(`${name} `))
    .map((l) => ({ l, part: l.name.toUpperCase().slice(name.length + 1) }));
  const out = new Map<
    string,
    { toId: string; toName: string; area: string; sceneIds: string[]; refs: string[] }
  >();
  for (const s of data.scenes.filter((x) => x.locationId === location.id)) {
    const first = headingParts(s.slugline).areas[0];
    if (!first || /ENTRANCE|DOOR|OUTSIDE|EXTERIOR/.test(first)) continue;
    // GYMNASIUM for "… Gym": the part starts with the other's name, or the other way round
    const to = others.find(({ part }) => first === part || first.startsWith(part) || part.startsWith(first));
    if (!to) continue;
    const item = out.get(to.l.id) ?? {
      toId: to.l.id,
      toName: to.l.name,
      area: first.toLowerCase(),
      sceneIds: [],
      refs: [],
    };
    item.sceneIds.push(s.id);
    item.refs.push(sceneRef(episodeNo.get(s.episodeId), s.sceneNumber));
    out.set(to.l.id, item);
  }
  // a whole Location that is a part of another: its words are that one's name and one of its areas
  // ("SCHOOL COURTYARD" = the courtyard of COASTAL HIGH SCHOOL)
  const words = name.split(" ");
  for (const other of data.locations.filter((l) => l.id !== location.id && !l.trashedAt)) {
    const otherName = other.name.toUpperCase();
    const areas = new Set<string>();
    for (const s of data.scenes.filter((x) => x.locationId === other.id)) {
      const { place, areas: named } = headingParts(s.slugline);
      if (place.startsWith(`${otherName} `)) areas.add(place.slice(otherName.length + 1));
      for (const a of named) areas.add(a);
    }
    const area = [...areas].find((a) => name.endsWith(` ${a}`) || name === a);
    if (!area || out.has(other.id)) continue;
    const lead = words.slice(0, words.length - area.split(" ").length);
    if (!lead.every((w) => otherName.split(" ").includes(w))) continue;
    const mine = data.scenes.filter((x) => x.locationId === location.id);
    if (!mine.length) continue;
    out.set(other.id, {
      toId: other.id,
      toName: other.name,
      area: area.toLowerCase(),
      sceneIds: mine.map((x) => x.id),
      refs: mine.map((x) => sceneRef(episodeNo.get(x.episodeId), x.sceneNumber)),
    });
  }
  return [...out.values()];
}
