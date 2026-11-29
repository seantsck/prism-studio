import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRepository } from "@/data/memory-repository";
import type { Asset, IdentityRef } from "@/domain/schemas";

/**
 * A Character played by an Actor whose own set holds copies of the Actor's pictures (added from the library before
 * an Actor stopped being copied in whole): the page shows them as the Actor's at once (nothing written), they go back
 * to the Actor for real when its own views are made, and it is listed among the home page's characters. Through the
 * REAL loaders in memory mode.
 */
vi.hoisted(() => {
  process.env.PRISM_STUDIO_PERSISTENCE = "memory";
});
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn(), notFound: vi.fn() }));
vi.mock("@/server/auth", () => ({
  requireUser: async () => ({ kind: "memory", id: "tester" }),
  getCurrentUser: async () => null,
}));

import { createStandaloneCharacter } from "../library-actions";
import { charactersPlayedByActors, loadLibrary } from "../character-library";
import { handBackActorCopies, withActorCopiesLent } from "../actor-copies";

let repo: MemoryRepository;
beforeEach(() => {
  repo = new MemoryRepository();
  globalThis.__prismMemoryRepo = repo;
});
afterEach(() => vi.clearAllMocks());

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

/** The legacy state: Sean of the drama played by the actor Ren, his own front slot holding a locked copy of Ren's. */
async function legacy() {
  await createStandaloneCharacter(form({ prompt: "A courier named Ren with a scar over one eye." }));
  const ren = (await loadLibrary()).characters.find((c) => c.name === "Ren")!;
  const drama = (await repo.loadProject("ojousama"))!;
  const sean = drama.characters.find((c) => c.name === "Sean")!;
  await repo.upsert(drama.project.id, "characters", { ...sean, actorId: ren.characterId });
  const copy: Asset = {
    ...drama.assets[0]!,
    id: "00000000-0000-4000-9200-000000000001",
    projectId: drama.project.id,
    type: "image",
    purpose: "identity_ref",
    source: "provider_output",
    objectPath: "copied/ren-front.png",
    checksum: "f".repeat(64),
    metadata: { copiedFrom: { projectId: ren.projectId, assetId: "00000000-0000-4000-9200-0000000000aa" } },
  } as Asset;
  await repo.upsert(drama.project.id, "assets", copy);
  const front = drama.identityRefs.find((r) => r.characterId === sean.id && r.slot === "front")!;
  const ref: IdentityRef = { ...front, assetId: copy.id, locked: true };
  await repo.upsert(drama.project.id, "identityRefs", ref);
  return { ren, seanId: sean.id, refId: ref.id };
}

describe("copies of an Actor's pictures in a Character's own set", () => {
  it("are shown as the Actor's at once, without writing anything", async () => {
    const { seanId, refId } = await legacy();
    const data = (await repo.loadProject("ojousama"))!;
    const shown = await withActorCopiesLent(data, seanId);
    const ref = shown.identityRefs.find((r) => r.id === refId)!;
    expect(ref).toMatchObject({ slot: "additional", locked: false, label: "Ren (actor): Front" });
    expect((ref.metadata as { fromActor?: { view?: string } }).fromActor?.view).toBe("front");
    // nothing written: the stored reference is still the locked copy in the front slot
    const stored = (await repo.loadProject("ojousama"))!.identityRefs.find((r) => r.id === refId)!;
    expect(stored).toMatchObject({ slot: "front", locked: true });
  });

  it("go back to the Actor for real when the Character's own views are made (once)", async () => {
    const { seanId, refId } = await legacy();
    expect(await handBackActorCopies((await repo.loadProject("ojousama"))!, seanId)).toBe(1);
    const stored = (await repo.loadProject("ojousama"))!.identityRefs.find((r) => r.id === refId)!;
    expect(stored).toMatchObject({ slot: "additional", locked: false });
    expect(await handBackActorCopies((await repo.loadProject("ojousama"))!, seanId)).toBe(0);
  });

  it("a Character played by an Actor is among the home page's characters, once", async () => {
    const { seanId } = await legacy();
    const library = await loadLibrary();
    const extra = await charactersPlayedByActors(library.characters);
    expect(extra.filter((c) => c.characterId === seanId)).toHaveLength(1);
    expect(extra.every((c) => !c.actor)).toBe(true);
    // one already in the library is not listed twice
    expect(await charactersPlayedByActors([...library.characters, ...extra])).toEqual([]);
  });
});
