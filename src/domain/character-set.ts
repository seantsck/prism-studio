import { REFERENCE_SET_VIEWS } from "./generation/reference-studio";
import type { PartSize } from "./schemas";

/**
 * The reference views a Character's part needs before it is filmed. A lead is seen from every side, so it gets all
 * six; a supporting part the four that Shots draw on most (face on, 3/4, a profile, full body); a minor part or
 * extra only its face and its full figure. Any other view can still be made on the Character's own page.
 */
export type ReferenceViewId = (typeof REFERENCE_SET_VIEWS)[number]["id"];

const BY_SIZE: Record<PartSize, readonly ReferenceViewId[]> = {
  lead: REFERENCE_SET_VIEWS.map((v) => v.id),
  supporting: ["front", "three_quarter", "profile", "full_body"],
  minor: ["front", "full_body"],
};

/** The views this size of part needs, in the order they are made (the front first: the others are made from it). */
export const neededCharacterViews = (size: PartSize): readonly ReferenceViewId[] => BY_SIZE[size];
