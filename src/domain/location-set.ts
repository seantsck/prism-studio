import type { LocationImageIntent } from "./generation/subject-image";
import { locationBibleOf } from "./location-visual-bible";
import type { Location, ProjectData } from "./schemas";

/**
 * A Location's set of pictures, made in one go from its page (like a Character's reference views): the main view
 * first, then the others made FROM it so every picture shows the same place. Each finished view goes straight into
 * the Location's Visual Bible when its place there is empty: the main view as the canonical appearance, the others as
 * designated views. Four views cover what Shots need; the Reference Studio keeps every other kind for one-offs.
 */
export const LOCATION_SET_VIEWS = [
  { id: "main", label: "Main view", hint: "The place as most scenes see it" },
  { id: "establishing", label: "Establishing view", hint: "Wide, as the audience first sees it" },
  { id: "reverse", label: "Reverse angle", hint: "Looking back the other way" },
  { id: "variant", label: "Another time of day", hint: "The same place at the time the scenes need" },
] as const;
export type LocationSetViewId = (typeof LOCATION_SET_VIEWS)[number]["id"];

/** The key every view made from the set is submitted with: `locset-<batch>-<view>`. */
export const LOCATION_SET_KEY_PREFIX = "locset-";
export const locationSetKey = (batch: string, view: LocationSetViewId) =>
  `${LOCATION_SET_KEY_PREFIX}${batch}-${view}`;
/** The view a submission key was made for, or null for anything else. */
export function locationSetViewOfKey(key: string | null | undefined): LocationSetViewId | null {
  if (!key?.startsWith(LOCATION_SET_KEY_PREFIX)) return null;
  const view = key.slice(key.lastIndexOf("-") + 1);
  return LOCATION_SET_VIEWS.some((v) => v.id === view) ? (view as LocationSetViewId) : null;
}

/** The label a reverse angle is kept under among the Location's establishing views. */
export const REVERSE_LABEL = "reverse angle";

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

const DAYLIGHT =
  /^(DAY|MORNING|LATE MORNING|NOON|MIDDAY|LUNCHTIME|AFTERNOON|LATER|CONTINUOUS|MOMENTS LATER|SAME)$/i;

/** The time of day the variant shows: the most common non-daylight time of the place's scenes, else night. */
export function variantTime(data: Pick<ProjectData, "scenes">, locationId: string): string {
  const counts = new Map<string, number>();
  for (const s of data.scenes) {
    const t = s.timeOfDay.trim().replace(/\s+/g, " ").toUpperCase();
    if (s.locationId !== locationId || !t || DAYLIGHT.test(t)) continue;
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  return (best ?? "NIGHT").toLowerCase();
}

/** What each view is asked for: the Studio preset it uses and what is written with it. */
export function locationSetRequest(
  data: Pick<ProjectData, "scenes">,
  location: Pick<Location, "id">,
  view: LocationSetViewId,
): { intent: LocationImageIntent; direction: string; presetValue?: string } {
  switch (view) {
    case "main":
      return {
        intent: locationIntExt(data, location.id) === "EXT" ? "exterior_view" : "interior_view",
        direction: "",
      };
    case "establishing":
      return { intent: "establishing_view", direction: "" };
    case "reverse":
      return {
        intent: "alternate_angle",
        direction:
          "The reverse angle: the opposite side of the same place, looking back toward where the main view was taken from.",
      };
    case "variant":
      return { intent: "time_variant", direction: "", presetValue: variantTime(data, location.id) };
  }
}

/** The picture already in the Location's Visual Bible for each view (asset id), or nothing. */
export function locationSetSlots(location: Location): Record<LocationSetViewId, string | null> {
  const bible = locationBibleOf(location);
  const entry = (pick: (e: (typeof bible.entries)[number]) => boolean) =>
    bible.entries.find(pick)?.assetId ?? null;
  return {
    main: bible.canonicalAssetId ?? null,
    establishing: entry((e) => e.role === "establishing" && e.label.toLowerCase() !== REVERSE_LABEL),
    reverse: entry((e) => e.role === "establishing" && e.label.toLowerCase() === REVERSE_LABEL),
    variant: entry((e) => e.role === "variant"),
  };
}
