import { describe, expect, it } from "vitest";
import { neededCharacterViews } from "../character-set";

describe("the reference views a part needs", () => {
  it("a lead gets all six, a supporting part four, a minor part two; the front always first", () => {
    expect(neededCharacterViews("lead")).toEqual([
      "front",
      "three_quarter",
      "profile",
      "right_profile",
      "half_body",
      "full_body",
    ]);
    expect(neededCharacterViews("supporting")).toEqual(["front", "three_quarter", "profile", "full_body"]);
    expect(neededCharacterViews("minor")).toEqual(["front", "full_body"]);
  });
});
