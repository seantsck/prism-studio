import type pg from "pg";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { poolerFull, withConnectRetry } = await import("../db");

/** A full database pooler for a moment no longer fails the page: the connection is asked for again. */
const full = () =>
  Object.assign(new Error("(EMAXCONN) max client connections reached, limit: 200"), { code: "XX000" });

function fakePool(failures: Error[]) {
  const client = { id: "client" } as unknown as pg.PoolClient;
  const calls = { n: 0 };
  const pool = {
    connect: vi.fn(async () => {
      calls.n++;
      const err = failures.shift();
      if (err) throw err;
      return client;
    }),
  } as unknown as pg.Pool;
  return { pool, client, calls };
}

describe("connect retry", () => {
  it("knows a full pooler", () => {
    expect(poolerFull(full())).toBe(true);
    expect(poolerFull(new Error("sorry, too many clients already"))).toBe(true);
    expect(poolerFull(new Error("password authentication failed"))).toBe(false);
  });

  it("asks again while the pooler is full, then gets a connection", async () => {
    const { pool, client, calls } = fakePool([full(), full()]);
    await expect(withConnectRetry(pool, [1, 1, 1]).connect()).resolves.toBe(client);
    expect(calls.n).toBe(3);
  });

  it("gives up after the last wait, and never retries another error", async () => {
    const a = fakePool([full(), full(), full()]);
    await expect(withConnectRetry(a.pool, [1, 1]).connect()).rejects.toThrow(/EMAXCONN/);
    expect(a.calls.n).toBe(3);
    const b = fakePool([new Error("password authentication failed")]);
    await expect(withConnectRetry(b.pool, [1, 1]).connect()).rejects.toThrow(/password/);
    expect(b.calls.n).toBe(1);
  });
});
