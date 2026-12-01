import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { lookOfKey, lookPictureKey } from "../look-pictures";

describe("a Look picture's key", () => {
  it("names its Look (an id with dashes) after a batch with none, and nothing else is one", () => {
    const look = "1bb4a4e5-084a-4aa4-97f3-3c411c9ad58a";
    const key = lookPictureKey("9122ae0f41cc", look);
    expect(key).toBe(`lookpic-9122ae0f41cc-${look}`);
    expect(lookOfKey(key)).toBe(look);
    // a batch given with dashes loses them, so the Look is still read back whole
    expect(lookOfKey(lookPictureKey("ab-cd-ef", look))).toBe(look);
    expect(lookOfKey("views-9122ae0f41cc-front")).toBeNull();
    expect(lookOfKey("locset-9122ae0f41cc-main")).toBeNull();
    expect(lookOfKey(null)).toBeNull();
  });
});
