import { describe, expect, it } from "vitest";
import { seed } from "./helpers";
import {
  borrowedViewOf,
  canonicalViews,
  isBorrowed,
  lentViewOf,
  planBorrowedViews,
} from "../character-library";
import type { Asset, ProjectData } from "../schemas";

/**
 * A new Character made from another's references (an animated version, say) borrows its canonical views, each as the
 * view it is, so each of its own views is made by redrawing the matching one. Same files; never twice.
 */
let n = 0;
const ids = () => `00000000-0000-4000-9100-${String(++n).padStart(12, "0")}`;
function picture(data: ProjectData, name: string, objectPath: string | null = `p/${name}.png`): Asset {
  const a = {
    ...data.assets[0]!,
    id: ids(),
    projectId: data.project.id,
    type: "image",
    purpose: "identity_ref",
    source: "provider_output",
    name,
    objectPath,
    checksum: name.padStart(64, "0"),
    metadata: {},
  } as Asset;
  data.assets.push(a);
  return a;
}

describe("New Characters from a Character's references", () => {
  it("the canonical views are the stored pictures of the own set, in the studio's order; lent ones are not", () => {
    const data = seed();
    const sean = data.characters.find((c) => c.name === "Sean")!;
    const front = picture(data, "front");
    const half = picture(data, "half");
    const lent = picture(data, "lent");
    data.identityRefs.find((r) => r.characterId === sean.id && r.slot === "front")!.assetId = front.id;
    data.identityRefs.push(
      {
        id: ids(),
        characterId: sean.id,
        slot: "additional",
        assetId: half.id,
        label: "",
        metadata: { view: "half_body" },
        locked: false,
      },
      {
        id: ids(),
        characterId: sean.id,
        slot: "additional",
        assetId: lent.id,
        label: "",
        metadata: { fromActor: { actorId: ids(), assetId: lent.id, slot: "front", view: "profile" } },
        locked: false,
      },
    );
    expect(canonicalViews(data, sean.id).map((v) => [v.view, v.assetId])).toEqual([
      ["front", front.id],
      ["half_body", half.id],
    ]);
  });

  it("a new Character borrows them as the views they are, the same files, and never twice", () => {
    const data = seed();
    const sean = data.characters.find((c) => c.name === "Sean")!;
    const front = picture(data, "front2");
    data.identityRefs.find((r) => r.characterId === sean.id && r.slot === "front")!.assetId = front.id;
    const anime = { ...sean, id: ids(), name: "Sean (anime)", artStyle: "anime", likenessFromId: sean.id };
    data.characters.push(anime);
    const refs = planBorrowedViews(data, sean.id, anime.id, ids);
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({
      characterId: anime.id,
      slot: "additional",
      assetId: front.id,
      label: "Sean: Front",
    });
    expect(isBorrowed(refs[0]!)).toBe(true);
    expect(borrowedViewOf(refs[0]!)).toBe("front");
    expect(lentViewOf(refs[0]!)).toBe("front");
    // its own views stay its own: the borrowed one is not a canonical view of the new Character
    data.identityRefs.push(...refs);
    expect(canonicalViews(data, anime.id)).toEqual([]);
    expect(planBorrowedViews(data, sean.id, anime.id, ids)).toEqual([]);
  });

  it("a view with no stored picture is not borrowed", () => {
    const data = seed();
    const sean = data.characters.find((c) => c.name === "Sean")!;
    const empty = picture(data, "empty", null);
    data.identityRefs.find((r) => r.characterId === sean.id && r.slot === "front")!.assetId = empty.id;
    const anime = { ...sean, id: ids(), name: "Sean (anime)" };
    data.characters.push(anime);
    expect(planBorrowedViews(data, sean.id, anime.id, ids)).toEqual([]);
  });
});
