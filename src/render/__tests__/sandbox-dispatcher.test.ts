import { describe, expect, it } from "vitest";
import { RenderSandboxDispatcher, type RenderMachine } from "../sandbox-dispatcher";

function harness(o: { claimable: number; max?: number; launchFails?: boolean }) {
  let now = 0;
  let claimable = o.claimable;
  const finish: Array<() => void> = [];
  let here = 0;
  const d = new RenderSandboxDispatcher({
    claimableCount: async () => claimable,
    launch: async (): Promise<RenderMachine> => {
      if (o.launchFails) throw new Error("no sandbox");
      return { done: new Promise<void>((r) => finish.push(r)) };
    },
    renderHere: async () => {
      here++;
      claimable--;
    },
    now: () => now,
    maxMachines: o.max ?? 3,
    bootGraceMs: 60_000,
  });
  return {
    d,
    finish,
    get here() {
      return here;
    },
    set claimable(n: number) {
      claimable = n;
    },
    advance: (ms: number) => (now += ms),
  };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("render machines: one per waiting render, never two for one", () => {
  it("starts one machine per claimable render, up to the maximum", async () => {
    const h = harness({ claimable: 5, max: 3 });
    expect(await h.d.tick()).toBe(3);
    expect(h.d.machines).toBe(3);
    expect(await h.d.tick()).toBe(0); // at the maximum
  });

  it("a machine that has just started counts against the queue until it has had time to claim", async () => {
    const h = harness({ claimable: 1 });
    expect(await h.d.tick()).toBe(1);
    expect(await h.d.tick()).toBe(0); // still booting: the one render already has its machine
    h.claimable = 0; // it claimed
    h.advance(120_000);
    expect(await h.d.tick()).toBe(0);
    h.claimable = 1; // a new render arrives while the first machine renders
    expect(await h.d.tick()).toBe(1);
  });

  it("a finished machine frees its place", async () => {
    const h = harness({ claimable: 2, max: 1 });
    expect(await h.d.tick()).toBe(1);
    h.claimable = 1;
    h.advance(120_000);
    expect(await h.d.tick()).toBe(0); // at the maximum
    h.finish[0]!();
    await settle();
    expect(h.d.machines).toBe(0);
    expect(await h.d.tick()).toBe(1);
  });

  it("when no machine can be started, the render is made here instead (it never stalls)", async () => {
    const h = harness({ claimable: 2, launchFails: true });
    expect(await h.d.tick()).toBe(0);
    expect(h.here).toBe(1);
    expect(await h.d.tick()).toBe(0);
    expect(h.here).toBe(2);
    expect(await h.d.tick()).toBe(0);
    expect(h.here).toBe(2); // nothing left
  });
});
