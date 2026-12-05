import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { CheckResult, PictureCheckBrief } from "@/domain/picture-check";

/**
 * Picture checks (migration 0081, docs/picture-checks.md). The owner's side asks for checks (with everything a check
 * needs frozen on it) and reads what came back; the worker's side claims a queued check, runs it and writes the result.
 */
export type CheckStatus = "queued" | "running" | "done" | "failed" | "stopped";

export interface PictureCheck {
  id: string;
  projectId: string;
  userId: string;
  shotId: string;
  frameAssetId: string;
  referenceAssetIds: string[];
  brief: PictureCheckBrief;
  status: CheckStatus;
  estimateUsd: number;
  createdAt: string;
  startedAt: string | null;
  leaseUntil: string | null;
  finishedAt: string | null;
  verdict: CheckResult["verdict"] | null;
  result: (CheckResult & { answer?: unknown }) | null;
  model: string | null;
  costUsd: number | null;
  error: string | null;
}

export interface NewCheck {
  projectId: string;
  userId: string;
  shotId: string;
  frameAssetId: string;
  referenceAssetIds: string[];
  brief: PictureCheckBrief;
  estimateUsd: number;
}

export interface CheckAssetRow {
  id: string;
  objectPath: string | null;
  mime: string | null;
}

export interface CheckFinish {
  status: "done" | "failed";
  verdict: CheckResult["verdict"] | null;
  result: (CheckResult & { answer?: unknown }) | null;
  model: string | null;
  costUsd: number | null;
  error: string | null;
}

/** the owner's side (RLS as the signed-in user) */
export interface PictureCheckOwner {
  request(checks: NewCheck[]): Promise<number>;
  /** the project's checks, newest first (bounded) */
  list(projectId: string): Promise<PictureCheck[]>;
  /** stops the checks not started yet; returns how many */
  stopQueued(projectId: string): Promise<number>;
  autoOn(projectId: string): Promise<boolean>;
  setAuto(projectId: string, userId: string, auto: boolean): Promise<void>;
}

/** the worker's side (its own least-privilege role) */
export interface PictureCheckWorker {
  /** takes the oldest queued check (or one whose lease ran out) */
  claim(leaseSeconds: number, at: Date): Promise<PictureCheck | null>;
  assetsOf(ids: string[]): Promise<CheckAssetRow[]>;
  finish(id: string, f: CheckFinish, at: Date): Promise<void>;
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
const num = (v: unknown) => (v == null ? null : Number(v));
const checkOf = (r: Record<string, unknown>): PictureCheck => ({
  id: String(r.id),
  projectId: String(r.project_id),
  userId: String(r.user_id),
  shotId: String(r.shot_id),
  frameAssetId: String(r.frame_asset_id),
  referenceAssetIds: ((r.reference_asset_ids as string[]) ?? []).map(String),
  brief: r.brief as PictureCheckBrief,
  status: String(r.status) as CheckStatus,
  estimateUsd: Number(r.estimate_usd),
  createdAt: iso(r.created_at)!,
  startedAt: iso(r.started_at),
  leaseUntil: iso(r.lease_until),
  finishedAt: iso(r.finished_at),
  verdict: (r.verdict as PictureCheck["verdict"]) ?? null,
  result: (r.result as PictureCheck["result"]) ?? null,
  model: r.model == null ? null : String(r.model),
  costUsd: num(r.cost_usd),
  error: r.error == null ? null : String(r.error),
});
/** Postgres "relation does not exist": migration 0081 not applied yet */
export const missingTable = (e: unknown) => (e as { code?: string })?.code === "42P01";

export class PostgresPictureChecks implements PictureCheckOwner, PictureCheckWorker {
  constructor(
    private readonly pool: Pool,
    private readonly preamble: string,
  ) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query(this.preamble);
      const out = await fn(c);
      await c.query("commit");
      return out;
    } catch (e) {
      await c.query("rollback").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  async request(checks: NewCheck[]) {
    if (!checks.length) return 0;
    return this.tx(async (c) => {
      for (const k of checks)
        await c.query(
          `insert into picture_checks
             (project_id, user_id, shot_id, frame_asset_id, reference_asset_ids, brief, estimate_usd)
           values ($1, $2, $3, $4, $5::uuid[], $6::jsonb, $7)`,
          [
            k.projectId,
            k.userId,
            k.shotId,
            k.frameAssetId,
            k.referenceAssetIds,
            JSON.stringify(k.brief),
            k.estimateUsd,
          ],
        );
      return checks.length;
    });
  }

  async list(projectId: string) {
    try {
      return await this.tx(async (c) =>
        (
          await c.query(
            `select * from picture_checks where project_id = $1 order by created_at desc limit 3000`,
            [projectId],
          )
        ).rows.map(checkOf),
      );
    } catch (e) {
      if (missingTable(e)) return [];
      throw e;
    }
  }

  async stopQueued(projectId: string) {
    return this.tx(
      async (c) =>
        (
          await c.query(
            `update picture_checks set status = 'stopped', finished_at = now()
              where project_id = $1 and status = 'queued'`,
            [projectId],
          )
        ).rowCount ?? 0,
    );
  }

  async autoOn(projectId: string) {
    try {
      return await this.tx(
        async (c) =>
          !!(await c.query(`select auto from picture_check_settings where project_id = $1`, [projectId]))
            .rows[0]?.auto,
      );
    } catch (e) {
      if (missingTable(e)) return false;
      throw e;
    }
  }

  async setAuto(projectId: string, userId: string, auto: boolean) {
    await this.tx((c) =>
      c.query(
        `insert into picture_check_settings (project_id, user_id, auto, updated_at) values ($1, $2, $3, now())
         on conflict (project_id) do update set auto = excluded.auto, updated_at = now()`,
        [projectId, userId, auto],
      ),
    );
  }

  async claim(leaseSeconds: number, at: Date) {
    return this.tx(async (c) => {
      const row = (
        await c.query(
          `select * from picture_checks
            where status = 'queued' or (status = 'running' and lease_until < $1)
            order by created_at limit 1 for update skip locked`,
          [at.toISOString()],
        )
      ).rows[0];
      if (!row) return null;
      const lease = new Date(at.getTime() + leaseSeconds * 1000).toISOString();
      const updated = (
        await c.query(
          `update picture_checks set status = 'running', started_at = coalesce(started_at, $2), lease_until = $3
            where id = $1 returning *`,
          [row.id, at.toISOString(), lease],
        )
      ).rows[0];
      return updated ? checkOf(updated) : null;
    });
  }

  async assetsOf(ids: string[]) {
    if (!ids.length) return [];
    return this.tx(async (c) =>
      (await c.query(`select id, object_path, mime from assets where id = any($1::uuid[])`, [ids])).rows.map(
        (r) => ({
          id: String(r.id),
          objectPath: r.object_path == null ? null : String(r.object_path),
          mime: r.mime == null ? null : String(r.mime),
        }),
      ),
    );
  }

  async finish(id: string, f: CheckFinish, at: Date) {
    await this.tx((c) =>
      c.query(
        `update picture_checks
            set status = $2, verdict = $3, result = $4::jsonb, model = $5, cost_usd = $6, error = $7,
                finished_at = $8, lease_until = null
          where id = $1 and status in ('queued', 'running')`,
        [
          id,
          f.status,
          f.verdict,
          f.result == null ? null : JSON.stringify(f.result),
          f.model,
          f.costUsd,
          f.error == null ? null : f.error.slice(0, 500),
          at.toISOString(),
        ],
      ),
    );
  }
}

/** Memory mode and tests: the same rules in a process. */
export class MemoryPictureChecks implements PictureCheckOwner, PictureCheckWorker {
  checks: PictureCheck[] = [];
  auto = new Map<string, boolean>();
  constructor(private readonly assets: (ids: string[]) => Promise<CheckAssetRow[]> = async () => []) {}

  async request(checks: NewCheck[]) {
    const now = new Date().toISOString();
    for (const k of checks)
      this.checks.push({
        ...k,
        id: randomUUID(),
        status: "queued",
        createdAt: now,
        startedAt: null,
        leaseUntil: null,
        finishedAt: null,
        verdict: null,
        result: null,
        model: null,
        costUsd: null,
        error: null,
      });
    return checks.length;
  }
  async list(projectId: string) {
    return this.checks
      .filter((c) => c.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((c) => ({ ...c }));
  }
  async stopQueued(projectId: string) {
    let n = 0;
    for (const c of this.checks)
      if (c.projectId === projectId && c.status === "queued") {
        c.status = "stopped";
        c.finishedAt = new Date().toISOString();
        n++;
      }
    return n;
  }
  async autoOn(projectId: string) {
    return this.auto.get(projectId) ?? false;
  }
  async setAuto(projectId: string, _userId: string, auto: boolean) {
    this.auto.set(projectId, auto);
  }
  async claim(leaseSeconds: number, at: Date) {
    const t = at.toISOString();
    const c = [...this.checks]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .find((x) => x.status === "queued" || (x.status === "running" && (x.leaseUntil ?? "") < t));
    if (!c) return null;
    c.status = "running";
    c.startedAt ??= t;
    c.leaseUntil = new Date(at.getTime() + leaseSeconds * 1000).toISOString();
    return { ...c };
  }
  assetsOf(ids: string[]) {
    return this.assets(ids);
  }
  async finish(id: string, f: CheckFinish, at: Date) {
    const c = this.checks.find((x) => x.id === id);
    if (!c || (c.status !== "queued" && c.status !== "running")) return;
    Object.assign(c, f, { finishedAt: at.toISOString(), leaseUntil: null });
  }
}
