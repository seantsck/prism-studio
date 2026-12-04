import "server-only";
import { attachDatabasePool } from "@vercel/functions";
import pg from "pg";
import { PRISM_STUDIO_SUPABASE_REF } from "@/lib/supabase/config";
import { connectionTargetsRef, deploymentTarget } from "@/lib/supabase/target";

/**
 * Guarded Postgres access for the dedicated Prism Studio Supabase project.
 * The connection string must contain this project ref, otherwise we refuse to connect, so a
 * misconfigured env can never point the app at another Supabase project.
 *
 * NOTE: this connection is a privileged server connection. Application code must never run statements
 * on it directly; it is only handed to UserRepository (which drops to role `authenticated` per
 * transaction so RLS applies) — see src/data/postgres-repository.ts.
 */
export { PRISM_STUDIO_SUPABASE_REF };

declare global {
  var __prismPool: pg.Pool | undefined;
}

export function getPool(): pg.Pool {
  const url = process.env.SUPABASE_DB_URL;
  if (!url) throw new Error("SUPABASE_DB_URL is not set");
  if (!connectionTargetsRef(url, deploymentTarget().ref)) {
    throw new Error("SUPABASE_DB_URL does not target the Prism Studio project; refusing to connect.");
  }
  if (!globalThis.__prismPool) {
    const pool = new pg.Pool({
      connectionString: url,
      ssl: { rejectUnauthorized: false },
      // few connections per server instance, let go quickly: a page that loads many pictures at once spreads over
      // many instances, and the database's pooler admits a fixed number of clients across all of them
      max: POOL_MAX,
      idleTimeoutMillis: POOL_IDLE_MS,
    });
    // On Vercel (Fluid compute) an instance is suspended between requests, and its idle-timeout timers do not run
    // while it is: its idle connections stayed open and kept counting against the pooler's 200 clients (2026-12-04
    // 07:24 UTC: a Film page of ~155 previews opened 427 connections in a minute and the site was refused for two
    // minutes). This releases idle clients before the instance is suspended. A no-op outside Vercel.
    attachDatabasePool(pool);
    globalThis.__prismPool = withConnectRetry(pool);
  }
  return globalThis.__prismPool;
}

export const POOL_MAX = 3;
// an idle connection kept by one of many server instances still counts against the pooler's client limit, so it is
// let go almost at once (a burst of picture previews spreads over dozens of instances)
export const POOL_IDLE_MS = 1_000;
/** waits before each new try when the pooler is full (about 9 s in all: a burst passes within a few seconds) */
export const CONNECT_RETRY_MS = [250, 750, 2000, 6000] as const;

/** The pooler refused a new client because it is full: nothing was run, so trying again is safe. */
export const poolerFull = (err: unknown) =>
  /EMAXCONN|max client connections reached|too many clients already|remaining connection slots are reserved/i.test(
    String((err as { message?: unknown })?.message ?? ""),
  );

/**
 * `pool.connect()` that waits and tries again (a few times) when the database's pooler is full for a moment, instead
 * of failing the page or action at once. Only a refused connection is retried: no statement has run yet.
 */
export function withConnectRetry(pool: pg.Pool, waits: readonly number[] = CONNECT_RETRY_MS): pg.Pool {
  const connect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
  const retrying = async (): Promise<pg.PoolClient> => {
    for (let i = 0; ; i++) {
      try {
        return await connect();
      } catch (err) {
        if (i >= waits.length || !poolerFull(err)) throw err;
        await new Promise((r) => setTimeout(r, waits[i]));
      }
    }
  };
  // the callback form (pool.query uses it) is left as it is
  pool.connect = ((cb?: unknown) =>
    typeof cb === "function"
      ? (connect as unknown as (c: unknown) => void).call(pool, cb)
      : retrying()) as typeof pool.connect;
  return pool;
}
