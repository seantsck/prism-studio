// The Film waiting list on a real database (migration 0077, docs/film-waiting-list.md).
//   npm run db:film-waiting
//
// Jobs are created through the owner's path (RLS as the dev user) and released by the worker's store on the worker
// role's own connection (or SET ROLE when no worker login is configured). It proves:
//   • a waiting job is created without being refused by the project's active limit or the per-minute limit;
//   • waiting jobs take no slot and are never due until released;
//   • the worker releases each project's oldest waiting jobs into its free slots, and no more;
//   • Stop (queued → cancelled) takes a waiting job off the list; a released job can never wait again.
// Rows it creates are removed afterwards. Never touches another project.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { PostgresGenerationData } from "../src/data/generation-postgres";
import { AdminRepository, rlsPreamble } from "../src/data/postgres-repository";
import { readGenerationConfig } from "../src/generation/config";
import { createRegistry } from "../src/generation/registry";
import { prepareSubmission } from "../src/generation/submission";
import { assertDevUserExists, readDevUserEnv } from "./lib/dev-user.mjs";
import { startScript } from "./lib/safety.mjs";
import { WORKER_ROLE } from "./lib/worker-role-spec.mjs";

const dev = readDevUserEnv();
startScript({
  mode: `Film waiting list tests (owner + ${WORKER_ROLE}; rows created, then removed)`,
  devOwner: dev.id,
});
const pool = new pg.Pool({ connectionString: dev.url, ssl: { rejectUnauthorized: false }, max: 6 });
await assertDevUserExists(pool, dev);
const workerUrl = process.env.PRISM_STUDIO_WORKER_DB_URL;
if (!workerUrl) {
  try {
    await pool.query(`grant ${WORKER_ROLE} to current_user with set true`);
  } catch {
    await pool.query(`grant ${WORKER_ROLE} to current_user`);
  }
}
const workerPool = workerUrl
  ? new pg.Pool({ connectionString: workerUrl, ssl: { rejectUnauthorized: false }, max: 4 })
  : pool;
const WORKER_PREAMBLE = workerUrl ? "begin" : `begin; set local role ${WORKER_ROLE}`;
console.log(`worker connection: ${workerUrl ? "REAL LOGIN" : "SET ROLE (impersonation)"}`);

const results: Array<[string, boolean, string]> = [];
const check = (name: string, ok: boolean, detail = "") => results.push([name, ok, detail]);

const env = { NODE_ENV: "test", PRISM_STUDIO_MOCK_STAGE_DELAY_MS: "0" };
const config = readGenerationConfig(env);
const registry = createRegistry(env, config);
const admin = new AdminRepository(pool, dev.id);
const ownerGen = new PostgresGenerationData(pool, rlsPreamble({ sub: dev.id }));
const workerStore = new PostgresGenerationData(workerPool, WORKER_PREAMBLE);
const created: string[] = [];
const LIMIT = 3;

try {
  const data = (await admin.loadProject("ojousama"))!;
  const projectId = data.project.id;
  const shot = data.shots.find((s) => s.shotCode === "3A")!;
  const submit = async (waitForSlot: boolean, maxActive = LIMIT) => {
    const key = `film-wait-${randomUUID()}`;
    const args = {
      data,
      shotId: shot.id,
      registry,
      provider: "mock",
      modelId: "mock-video-1",
      userId: dev.id,
      idempotencyKey: key,
      config,
    };
    const first = prepareSubmission({ ...args, acknowledged: [] });
    const ack = first.evaluation.compatibility?.ignoredFeatures.map((f) => f.id) ?? [];
    const p = prepareSubmission({ ...args, acknowledged: ack });
    if (!p.input) throw new Error(`gate: ${JSON.stringify(p.evaluation.gate.blockers)}`);
    const out = await ownerGen.createAttemptWithJob({
      ...p.input,
      allowConcurrentOnShot: true,
      waitForSlot,
      // a per-minute limit of 1: only waiting jobs may pass it
      limits: { maxActivePerProject: maxActive, maxSubmitsPerMinutePerUser: waitForSlot ? 1 : 100 },
    });
    created.push(out.attempt.id);
    return out.job;
  };
  const jobRow = async (id: string) =>
    (
      await pool.query("select status, waiting_for_slot, next_run_at from generation_jobs where id = $1", [
        id,
      ])
    ).rows[0] as { status: string; waiting_for_slot: boolean; next_run_at: Date };
  const release = () =>
    workerStore.claim({
      workerId: "film-wait-test",
      now: new Date().toISOString(),
      leaseMs: 30_000,
      limit: 0, // release only: nothing is claimed (and so nothing is run)
      maxActivePerProject: LIMIT,
    });
  const busyHere = async () => (await ownerGen.listActiveProjectJobs(projectId)).length;
  // only this project's other work counts; start from a project with nothing active
  const before = await busyHere();
  check("the test project starts with nothing active", before === 0, `${before} active`);

  // ── 5 waiting jobs: not refused by the limits, not due, not counted ──
  const waiting = [];
  for (let i = 0; i < 5; i++) waiting.push(await submit(true));
  const rows = await Promise.all(waiting.map((j) => jobRow(j.id)));
  check(
    "5 waiting jobs created past a per-minute limit of 1 and the project's limit",
    rows.every((r) => r.status === "queued" && r.waiting_for_slot),
    JSON.stringify(rows.map((r) => [r.status, r.waiting_for_slot])),
  );
  check(
    "a waiting job is never due",
    rows.every((r) => r.next_run_at.getUTCFullYear() === 9999),
    rows.map((r) => r.next_run_at.toISOString()).join(","),
  );
  check("waiting jobs take no slot", (await busyHere()) === 0, `${await busyHere()} active`);
  check(
    "the Film page still sees them (withWaiting)",
    (await ownerGen.listActiveProjectJobs(projectId, { withWaiting: true })).length === 5,
  );

  // ── two ordinary jobs fill 2 of the 3 slots: one more is released, the oldest ──
  const a = await submit(false);
  const b = await submit(false);
  await release();
  const afterOne = await Promise.all(waiting.map((j) => jobRow(j.id)));
  check(
    "with 2 of 3 slots busy, exactly the oldest waiting job is released (and made due now)",
    !afterOne[0]!.waiting_for_slot &&
      afterOne[0]!.next_run_at.getTime() <= Date.now() + 1000 &&
      afterOne.slice(1).every((r) => r.waiting_for_slot),
    JSON.stringify(afterOne.map((r) => r.waiting_for_slot)),
  );
  check("the project's slots are full, not over", (await busyHere()) === LIMIT, `${await busyHere()} active`);
  await release();
  check(
    "a full project releases nothing more",
    (await Promise.all(waiting.map((j) => jobRow(j.id)))).filter((r) => !r.waiting_for_slot).length === 1,
  );
  check(
    "an ordinary submission is refused while the slots are full (the limit still holds for it)",
    await submit(false)
      .then(() => false)
      .catch((e: Error & { code?: string }) => e.code === "project_busy"),
  );

  // ── Stop: an ordinary job cancelled frees a slot; the next oldest is released ──
  await ownerGen.requestCancel(a.id, new Date().toISOString());
  await ownerGen.requestCancel(b.id, new Date().toISOString());
  await release();
  const afterStop = await Promise.all(waiting.map((j) => jobRow(j.id)));
  check(
    "two freed slots release the next two, in order",
    afterStop.map((r) => r.waiting_for_slot).join() === "false,false,false,true,true",
    JSON.stringify(afterStop.map((r) => r.waiting_for_slot)),
  );

  // ── Stop on a waiting job: cancelled, never sent, off the list ──
  const off = await ownerGen.requestCancel(waiting[4]!.id, new Date().toISOString());
  const offRow = await jobRow(waiting[4]!.id);
  check(
    "a waiting job stopped is cancelled at once and no longer waiting",
    off?.status === "cancelled" && offRow.status === "cancelled" && !offRow.waiting_for_slot,
    JSON.stringify(offRow),
  );

  // ── the worker role: may release, may never put a job back on the list ──
  const c = await workerPool.connect();
  try {
    await c.query(WORKER_PREAMBLE);
    const err = await c
      .query("update generation_jobs set waiting_for_slot = true where id = $1", [waiting[0]!.id])
      .then(() => null)
      .catch((e: Error) => e.message);
    check("a released job can never wait again", !!err && /already released/.test(err), err ?? "updated");
  } finally {
    await c.query("rollback").catch(() => undefined);
    c.release();
  }
  const insertErr = await pool
    .query(
      "update generation_jobs set status = 'cancelled', cancelled_at = now(), cancel_outcome = 'local_only', waiting_for_slot = true where id = $1",
      [waiting[3]!.id],
    )
    .then(() => null)
    .catch((e: Error) => e.message);
  check(
    "only a queued job can be on the list (leaving queued clears it)",
    insertErr === null && !(await jobRow(waiting[3]!.id)).waiting_for_slot,
    insertErr ?? "",
  );

  // ── an engine turning the project's requests away (a rate limit): released gently ──
  // start clean: nothing of the project active or waiting
  await pool.query(
    `update generation_jobs set status = 'cancelled', cancelled_at = now(), cancel_outcome = 'local_only'
      where attempt_id = any($1::uuid[]) and status = 'queued'`,
    [created],
  );
  const more = [await submit(true), await submit(true), await submit(true)];
  const held = await submit(false);
  // a job of the engine waits to try again after the engine turned it away
  await pool.query(
    "update generation_jobs set last_error_category = 'rate_limit', last_error_message = 'busy' where id = $1",
    [held.id],
  );
  await release();
  const freed = async () =>
    (await Promise.all(more.map((j) => jobRow(j.id)))).filter((r) => !r.waiting_for_slot).length;
  check("while the engine turns a request away, nothing more of it starts", (await freed()) === 0);
  // that request gives up (not charged); the engine turned one away moments ago: one at a time
  await pool.query(
    "update generation_jobs set status = 'failed', failed_at = now(), completed_at = now() where id = $1",
    [held.id],
  );
  await release();
  check("after a refusal, one at a time", (await freed()) === 1, `${await freed()} released`);
  await release();
  check("…and not the next while that one is going", (await freed()) === 1, `${await freed()} released`);
  // three refusals in a row, none made since: nothing more starts for a while (a longer limit)
  await pool.query(
    `update generation_jobs set status = 'cancelled', cancelled_at = now(), cancel_outcome = 'local_only'
      where id = any($1::uuid[]) and not waiting_for_slot and status = 'queued'`,
    [more.map((j) => j.id)],
  );
  const refused = [await submit(false), await submit(false)];
  await pool.query(
    `update generation_jobs set status = 'failed', failed_at = now(), completed_at = now(),
            last_error_category = 'rate_limit'
      where id = any($1::uuid[])`,
    [refused.map((j) => j.id)],
  );
  await release();
  const left = (await Promise.all(more.map((j) => jobRow(j.id)))).filter((r) => r.waiting_for_slot).length;
  check(
    "after 3 refusals in a row (none made since), nothing more of that engine starts",
    left === 2,
    `${left} still waiting`,
  );

  // the engine says the account is out of credit: nothing more starts for a while (it would only fail too)
  await pool.query(
    `update generation_jobs set status = 'cancelled', cancelled_at = now(), cancel_outcome = 'local_only'
      where attempt_id = any($1::uuid[]) and status = 'queued'`,
    [created],
  );
  await pool.query(
    `update generation_jobs set failed_at = now() - interval '3 hours'
      where attempt_id = any($1::uuid[]) and status = 'failed'`,
    [created],
  );
  const later = [await submit(true), await submit(true)];
  const broke = await submit(false);
  await pool.query(
    `update generation_jobs set status = 'failed', failed_at = now(), completed_at = now(),
            last_error_category = 'quota', last_error_code = 'runway_400_credits'
      where id = $1`,
    [broke.id],
  );
  await release();
  const held2 = (await Promise.all(later.map((j) => jobRow(j.id)))).filter((r) => r.waiting_for_slot).length;
  check(
    "an engine out of credit starts nothing more: what waits keeps waiting",
    held2 === 2,
    `${held2} waiting`,
  );
} catch (e) {
  check("ran to the end", false, (e as Error).stack ?? String(e));
} finally {
  if (created.length)
    await pool.query("delete from generation_attempts where id = any($1::uuid[])", [created]);
  if (workerUrl) await workerPool.end();
}

let failed = 0;
for (const [name, ok, detail] of results) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail && !ok ? `  — ${detail}` : ""}`);
  if (!ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} passed`);
await pool.end();
process.exit(failed ? 1 : 0);
