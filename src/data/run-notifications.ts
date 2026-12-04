import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { RunJob } from "@/domain/run-notify";

/**
 * Run notifications (migration 0078, docs/run-notifications.md). The owner's side records a run and the devices to
 * notify; the worker's side watches open runs, marks them, and drops devices the push service no longer knows.
 */
/** what a run made (0079): the words of its message follow it */
export const RUN_KINDS = [
  "film",
  "pictures",
  "redo",
  "voices",
  "sound",
  "music",
  "backgrounds",
  "looks",
  "places",
  "cast",
  // 0080: an episode video (one render, not clip tries)
  "render",
] as const;
export type RunKind = (typeof RUN_KINDS)[number];

export interface RunNotification {
  id: string;
  projectId: string;
  userId: string;
  kind: RunKind;
  title: string;
  link: string;
  email: string | null;
  attemptIds: string[];
  /** 0080: the render this run is about (its attempt ids are then empty) */
  renderId: string | null;
  createdAt: string;
  stalledNotifiedAt: string | null;
  finishedAt: string | null;
  notifiedAt: string | null;
  outcome: Record<string, unknown>;
}

export interface PushSubscriptionRow {
  id: string;
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  label: string;
  createdAt: string;
  welcomedAt: string | null;
}

export interface NewRun {
  projectId: string;
  userId: string;
  kind: RunKind;
  title: string;
  link: string;
  email: string | null;
  attemptIds: string[];
  renderId?: string | null;
}

/** the owner's side (RLS as the signed-in user) */
export interface RunNotificationOwner {
  createRun(run: NewRun): Promise<RunNotification>;
  /** the project's runs not told about yet */
  openRuns(projectId: string): Promise<RunNotification[]>;
  savePush(sub: {
    userId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    label: string;
  }): Promise<void>;
  removePush(endpoint: string): Promise<void>;
  /** whether this device (its endpoint) is on */
  hasPush(endpoint: string): Promise<boolean>;
}

/** the worker's side (its own least-privilege role) */
export interface RunNotificationWorker {
  openRuns(limit: number): Promise<RunNotification[]>;
  jobsOf(attemptIds: string[]): Promise<RunJob[]>;
  /** a render's state as one job (0080): ready = succeeded; its last heartbeat counts as moving */
  renderJobOf(renderId: string): Promise<RunJob[]>;
  /** takes a finished run to tell about (finished_at); false when another worker already did (so only one sends) */
  claimFinished(id: string, at: string): Promise<boolean>;
  /** the run told about (notified_at), with what was sent: it leaves the open runs */
  finishRun(id: string, outcome: Record<string, unknown>, at: string): Promise<void>;
  /** marks a stall told about; false when another worker already did */
  claimStalled(id: string, at: string, before: string | null): Promise<boolean>;
  pushesOf(userId: string): Promise<PushSubscriptionRow[]>;
  newPushes(limit: number): Promise<PushSubscriptionRow[]>;
  claimWelcome(id: string, at: string): Promise<boolean>;
  removePush(id: string): Promise<void>;
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));
const runOf = (r: Record<string, unknown>): RunNotification => ({
  id: String(r.id),
  projectId: String(r.project_id),
  userId: String(r.user_id),
  kind: (RUN_KINDS as readonly string[]).includes(String(r.kind)) ? (String(r.kind) as RunKind) : "film",
  title: String(r.title),
  link: String(r.link),
  email: r.email == null ? null : String(r.email),
  attemptIds: (r.attempt_ids as string[]).map(String),
  renderId: r.render_id == null ? null : String(r.render_id),
  createdAt: iso(r.created_at)!,
  stalledNotifiedAt: iso(r.stalled_notified_at),
  finishedAt: iso(r.finished_at),
  notifiedAt: iso(r.notified_at),
  outcome: (r.outcome as Record<string, unknown>) ?? {},
});
const pushOf = (r: Record<string, unknown>): PushSubscriptionRow => ({
  id: String(r.id),
  userId: String(r.user_id),
  endpoint: String(r.endpoint),
  p256dh: String(r.p256dh),
  auth: String(r.auth),
  label: String(r.label ?? ""),
  createdAt: iso(r.created_at)!,
  welcomedAt: iso(r.welcomed_at),
});
/** Postgres "relation does not exist": migration 0078 not applied yet; read as empty, never an error page */
const missing = (e: unknown) => (e as { code?: string })?.code === "42P01";

export class PostgresRunNotifications implements RunNotificationOwner, RunNotificationWorker {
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

  async createRun(run: NewRun) {
    return this.tx(async (c) =>
      runOf(
        (
          await c.query(
            run.renderId
              ? `insert into run_notifications (project_id, user_id, kind, title, link, email, attempt_ids, render_id)
                 values ($1, $2, $3, $4, $5, $6, $7::uuid[], $8) returning *`
              : `insert into run_notifications (project_id, user_id, kind, title, link, email, attempt_ids)
                 values ($1, $2, $3, $4, $5, $6, $7::uuid[]) returning *`,
            [
              run.projectId,
              run.userId,
              run.kind,
              run.title,
              run.link,
              run.email,
              run.attemptIds,
              ...(run.renderId ? [run.renderId] : []),
            ],
          )
        ).rows[0],
      ),
    );
  }

  async openRuns(projectIdOrLimit: string | number) {
    try {
      return await this.tx(async (c) =>
        (typeof projectIdOrLimit === "string"
          ? await c.query(
              "select * from run_notifications where project_id = $1 and notified_at is null order by created_at",
              [projectIdOrLimit],
            )
          : await c.query(
              "select * from run_notifications where notified_at is null order by created_at limit $1",
              [projectIdOrLimit],
            )
        ).rows.map(runOf),
      );
    } catch (e) {
      if (missing(e)) return [];
      throw e;
    }
  }

  async savePush(sub: { userId: string; endpoint: string; p256dh: string; auth: string; label: string }) {
    await this.tx((c) =>
      c.query(
        `insert into push_subscriptions (user_id, endpoint, p256dh, auth, label) values ($1, $2, $3, $4, $5)
         on conflict (endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label`,
        [sub.userId, sub.endpoint, sub.p256dh, sub.auth, sub.label],
      ),
    );
  }

  async removePush(endpointOrId: string) {
    await this.tx((c) =>
      c.query("delete from push_subscriptions where endpoint = $1 or id::text = $1", [endpointOrId]),
    );
  }

  async hasPush(endpoint: string) {
    try {
      return await this.tx(
        async (c) =>
          ((await c.query("select 1 from push_subscriptions where endpoint = $1", [endpoint])).rowCount ??
            0) > 0,
      );
    } catch (e) {
      if (missing(e)) return false;
      throw e;
    }
  }

  async jobsOf(attemptIds: string[]): Promise<RunJob[]> {
    if (!attemptIds.length) return [];
    return this.tx(async (c) =>
      (
        await c.query(
          "select status, started_at, completed_at, created_at from generation_jobs where attempt_id = any($1::uuid[])",
          [attemptIds],
        )
      ).rows.map((r) => ({
        status: String(r.status),
        startedAt: iso(r.started_at),
        completedAt: iso(r.completed_at),
        createdAt: iso(r.created_at)!,
      })),
    );
  }

  async renderJobOf(renderId: string): Promise<RunJob[]> {
    return this.tx(async (c) =>
      (
        await c.query(
          "select status, created_at, started_at, heartbeat_at, completed_at, failed_at from episode_renders where id = $1",
          [renderId],
        )
      ).rows.map((r) => renderJob(r)),
    );
  }

  async claimFinished(id: string, at: string) {
    return this.tx(
      async (c) =>
        ((
          await c.query(
            `update run_notifications set finished_at = $2::timestamptz
              where id = $1 and finished_at is null and notified_at is null`,
            [id, at],
          )
        ).rowCount ?? 0) > 0,
    );
  }

  async finishRun(id: string, outcome: Record<string, unknown>, at: string) {
    await this.tx((c) =>
      c.query(
        "update run_notifications set notified_at = $3::timestamptz, outcome = $2::jsonb where id = $1 and notified_at is null",
        [id, JSON.stringify(outcome), at],
      ),
    );
  }

  async claimStalled(id: string, at: string, before: string | null) {
    return this.tx(
      async (c) =>
        ((
          await c.query(
            `update run_notifications set stalled_notified_at = $2::timestamptz
              where id = $1 and notified_at is null and finished_at is null
                and stalled_notified_at is not distinct from $3::timestamptz`,
            [id, at, before],
          )
        ).rowCount ?? 0) > 0,
    );
  }

  async pushesOf(userId: string) {
    return this.tx(async (c) =>
      (await c.query("select * from push_subscriptions where user_id = $1", [userId])).rows.map(pushOf),
    );
  }

  async newPushes(limit: number) {
    try {
      return await this.tx(async (c) =>
        (
          await c.query(
            "select * from push_subscriptions where welcomed_at is null order by created_at limit $1",
            [limit],
          )
        ).rows.map(pushOf),
      );
    } catch (e) {
      if (missing(e)) return [];
      throw e;
    }
  }

  async claimWelcome(id: string, at: string) {
    return this.tx(
      async (c) =>
        ((
          await c.query(
            "update push_subscriptions set welcomed_at = $2::timestamptz where id = $1 and welcomed_at is null",
            [id, at],
          )
        ).rowCount ?? 0) > 0,
    );
  }
}

/** A render as one job of its run: completed = succeeded, failed / cancelled as they are, the rest still going. */
export function renderJob(r: Record<string, unknown>): RunJob {
  const status = String(r.status);
  return {
    status:
      status === "completed"
        ? "succeeded"
        : status === "failed" || status === "cancelled"
          ? status
          : "running",
    // its heartbeat is the latest sign of work (a render runs for minutes without a part finishing)
    startedAt: iso(r.heartbeat_at) ?? iso(r.started_at),
    completedAt: iso(r.completed_at) ?? iso(r.failed_at),
    createdAt: iso(r.created_at)!,
  };
}

/** Memory mode and tests: the same rules in a process. */
export class MemoryRunNotifications implements RunNotificationOwner, RunNotificationWorker {
  runs: RunNotification[] = [];
  pushes: PushSubscriptionRow[] = [];
  constructor(
    private readonly jobs: (attemptIds: string[]) => Promise<RunJob[]>,
    private readonly renders: (renderId: string) => Promise<RunJob[]> = async () => [],
  ) {}

  async createRun(run: NewRun) {
    const row: RunNotification = {
      ...run,
      renderId: run.renderId ?? null,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      stalledNotifiedAt: null,
      finishedAt: null,
      notifiedAt: null,
      outcome: {},
    };
    this.runs.push(row);
    return { ...row };
  }
  async openRuns(projectIdOrLimit: string | number) {
    const open = this.runs.filter((r) => !r.notifiedAt);
    return (
      typeof projectIdOrLimit === "string"
        ? open.filter((r) => r.projectId === projectIdOrLimit)
        : open.slice(0, projectIdOrLimit)
    ).map((r) => ({ ...r }));
  }
  async savePush(sub: { userId: string; endpoint: string; p256dh: string; auth: string; label: string }) {
    const old = this.pushes.find((p) => p.endpoint === sub.endpoint);
    if (old) Object.assign(old, sub);
    else
      this.pushes.push({ ...sub, id: randomUUID(), createdAt: new Date().toISOString(), welcomedAt: null });
  }
  async removePush(endpointOrId: string) {
    this.pushes = this.pushes.filter((p) => p.endpoint !== endpointOrId && p.id !== endpointOrId);
  }
  async hasPush(endpoint: string) {
    return this.pushes.some((p) => p.endpoint === endpoint);
  }
  jobsOf(attemptIds: string[]) {
    return this.jobs(attemptIds);
  }
  renderJobOf(renderId: string) {
    return this.renders(renderId);
  }
  async claimFinished(id: string, at: string) {
    const r = this.runs.find((x) => x.id === id);
    if (!r || r.notifiedAt || r.finishedAt) return false;
    r.finishedAt = at;
    return true;
  }
  async finishRun(id: string, outcome: Record<string, unknown>, at: string) {
    const r = this.runs.find((x) => x.id === id);
    if (!r || r.notifiedAt) return;
    r.outcome = outcome;
    r.notifiedAt = at;
  }
  async claimStalled(id: string, at: string, before: string | null) {
    const r = this.runs.find((x) => x.id === id);
    if (!r || r.notifiedAt || r.finishedAt || r.stalledNotifiedAt !== before) return false;
    r.stalledNotifiedAt = at;
    return true;
  }
  async pushesOf(userId: string) {
    return this.pushes.filter((p) => p.userId === userId).map((p) => ({ ...p }));
  }
  async newPushes(limit: number) {
    return this.pushes.filter((p) => !p.welcomedAt).slice(0, limit);
  }
  async claimWelcome(id: string, at: string) {
    const p = this.pushes.find((x) => x.id === id);
    if (!p || p.welcomedAt) return false;
    p.welcomedAt = at;
    return true;
  }
}
