import { describe, expect, it } from "vitest";
import {
  locationIntExt,
  locationSetKey,
  locationSetRequest,
  locationSetSlots,
  locationSetViewOfKey,
  REVERSE_LABEL,
  variantTime,
} from "../location-set";
import type { Location, Scene } from "../schemas";

const scene = (locationId: string, intExt: string, timeOfDay: string) =>
  ({ locationId, intExt, timeOfDay }) as unknown as Scene;

describe("a location's set of pictures", () => {
  it("a submission key names its view", () => {
    expect(locationSetViewOfKey(locationSetKey("ab12", "reverse"))).toBe("reverse");
    expect(locationSetViewOfKey("views-ab12-front")).toBeNull();
    expect(locationSetViewOfKey(null)).toBeNull();
  });
  it("the main view is inside or outside as most scenes are; the variant is the scenes' night-time", () => {
    const scenes = [
      scene("gym", "INT", "MORNING"),
      scene("gym", "INT", "DUSK"),
      scene("gym", "INT", "DUSK"),
      scene("gym", "EXT", "NIGHT"),
      scene("yard", "EXT", "DAY"),
    ];
    expect(locationIntExt({ scenes }, "gym")).toBe("INT");
    expect(locationIntExt({ scenes }, "yard")).toBe("EXT");
    expect(variantTime({ scenes }, "gym")).toBe("dusk");
    expect(variantTime({ scenes }, "yard")).toBe("night");
    expect(locationSetRequest({ scenes }, { id: "gym" }, "main").intent).toBe("interior_view");
    expect(locationSetRequest({ scenes }, { id: "yard" }, "main").intent).toBe("exterior_view");
    expect(locationSetRequest({ scenes }, { id: "gym" }, "variant")).toEqual({
      intent: "time_variant",
      direction: "",
      presetValue: "dusk",
    });
  });
  it("each view's place in the Visual Bible: the canonical, an establishing view, the reverse angle, a variant", () => {
    const l = {
      visualBible: {
        canonicalAssetId: "a-main",
        entries: [
          { assetId: "a-rev", role: "establishing", label: REVERSE_LABEL },
          { assetId: "a-wide", role: "establishing", label: "wide" },
        ],
      },
    } as unknown as Location;
    expect(locationSetSlots(l)).toEqual({
      main: "a-main",
      establishing: "a-wide",
      reverse: "a-rev",
      variant: null,
    });
  });
});
