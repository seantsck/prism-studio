// Run notifications on a real database (migration 0078, docs/run-notifications.md).
//   npm run db:run-notifications
//
// The owner records a run and a device (RLS as the dev user); the worker's notifier, on the worker role's own login
// (or SET ROLE when none is configured), watches it with stand-in senders (nothing is sent anywhere). It proves:
//   • the owner sees and writes only their own rows; the worker reads them and changes only its status columns;
//   • a run is told about exactly once, when every clip try of it has finished, with what came out;
//   • a new device is welcomed once; a device the push service says is gone is removed;
//   • a run already told about is history: the worker can no longer change it.
// Rows it creates are removed afterwards. Never touches another project.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { PostgresGenerationData } from "../src/data/generation-postgres";
import { AdminRepository, rlsPreamble } from "../src/data/postgres-repository";
import { PostgresRunNotifications } from "../src/data/run-notifications";
import { readGenerationConfig } from "../src/generation/config";
import { createRegistry } from "../src/generation/registry";
import { PushGone, RunNotifier, type Email, type Push } from "../src/generation/run-notifier";
import { prepareSubmission } from "../src/generation/submission";
import { assertDevUserExists, readDevUserEnv } from "./lib/dev-user.mjs";
import { startScript } from "./lib/safety.mjs";
import { WORKER_ROLE } from "./lib/worker-role-spec.mjs";

const dev = readDevUserEnv();
startScript({
  mode: `run notification tests (owner + ${WORKER_ROLE}; rows created, then removed; nothing is sent)`,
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
const owner = new PostgresRunNotifications(pool, rlsPreamble({ sub: dev.id }));
const stranger = new PostgresRunNotifications(pool, rlsPreamble({ sub: randomUUID() }));
const worker = new PostgresRunNotifications(workerPool, WORKER_PREAMBLE);
const attempts: string[] = [];
const endpoints: string[] = [];
let runId = "";
let renderId = "";

async function asWorker(sql: string, params: unknown[] = []) {
  const c = await workerPool.connect();
  try {
    await c.query(WORKER_PREAMBLE);
    const r = await c.query(sql, params);
    return { count: r.rowCount ?? 0, error: null as string | null };
  } catch (e) {
    return { count: 0, error: (e as Error).message };
  } finally {
    await c.query("rollback").catch(() => undefined);
    c.release();
  }
}

try {
  const data = (await admin.loadProject("ojousama"))!;
  const projectId = data.project.id;
  const shot = data.shots.find((s) => s.shotCode === "3A")!;
  const submit = async () => {
    const args = {
      data,
      shotId: shot.id,
      registry,
      provider: "mock",
      modelId: "mock-video-1",
      userId: dev.id,
      idempotencyKey: `notify-${randomUUID()}`,
      config,
    };
    const first = prepareSubmission({ ...args, acknowledged: [] });
    const ack = first.evaluation.compatibility?.ignoredFeatures.map((f) => f.id) ?? [];
    const p = prepareSubmission({ ...args, acknowledged: ack });
    const out = await ownerGen.createAttemptWithJob({
      ...p.input!,
      allowConcurrentOnShot: true,
      waitForSlot: true,
      limits: { maxActivePerProject: 3, maxSubmitsPerMinutePerUser: 100 },
    });
    attempts.push(out.attempt.id);
    return out.job;
  };
  const a = await submit();
  const b = await submit();

  // ── the owner's side ──
  const run = await owner.createRun({
    projectId,
    userId: dev.id,
    kind: "film",
    title: "Notify test: filming",
    link: "https://studio.example.invalid/projects/ojousama/film?ep=x",
    email: "owner@example.invalid",
    // the first run: one clip, which the creator will stop
    attemptIds: [attempts[0]!],
  });
  runId = run.id;
  check(
    "the owner records a run",
    (await owner.openRuns(projectId)).some((r) => r.id === run.id),
  );
  check("another user sees none of it", (await stranger.openRuns(projectId)).length === 0);
  const forged = await stranger
    .createRun({ ...run, userId: dev.id })
    .then(() => "inserted")
    .catch((e: Error) => e.message);
  check("another user cannot record a run for this owner", /row-level security/.test(forged), forged);
  const endpoint = `https://push.example.invalid/${randomUUID()}`;
  endpoints.push(endpoint);
  await owner.savePush({ userId: dev.id, endpoint, p256dh: "key", auth: "secret", label: "test" });
  check("the owner turns a device on", await owner.hasPush(endpoint));
  check("another user cannot see that device", !(await stranger.hasPush(endpoint)));

  // ── the worker's side, with stand-in senders ──
  const emails: Email[] = [];
  const pushes: Push[] = [];
  const gone = new Set<string>();
  const notifier = new RunNotifier(
    worker,
    {
      email: async (m) => void emails.push(m),
      push: async (to, m) => {
        if (gone.has(to.endpoint)) throw new PushGone("gone");
        if (to.endpoint === endpoint) pushes.push(m);
      },
    },
    { info() {}, warn() {}, error() {} },
    0,
  );
  await notifier.check();
  check("a new device is welcomed once", pushes.length === 1 && /Notifications are on/.test(pushes[0]!.body));
  await notifier.check();
  check("not twice", pushes.length === 1);
  check("nothing is said while the run goes on", !emails.some((m) => m.subject.startsWith("Notify test")));

  // the first run ends with its only clip stopped by the creator: closed without a message
  await ownerGen.requestCancel(a.id, new Date().toISOString());
  await notifier.check();
  const quiet = emails.filter((m) => m.subject.startsWith("Notify test"));
  check(
    "a run the creator stopped entirely is closed quietly",
    quiet.length === 0 && pushes.length === 1,
    JSON.stringify(quiet),
  );

  // a second run: its clip fails, as a worker would leave it
  await pool.query(
    "update generation_jobs set status = 'failed', failed_at = now(), completed_at = now() where id = $1",
    [b.id],
  );
  const run2 = await owner.createRun({ ...run, attemptIds: [attempts[1]!] });
  await notifier.check();
  await notifier.check();
  const told = emails.filter((m) => m.subject.startsWith("Notify test"));
  check(
    "a finished run is told about once, by email and push, with what came out",
    told.length === 1 &&
      told[0]!.to === "owner@example.invalid" &&
      /1 failed/.test(told[0]!.subject) &&
      pushes.length === 2,
    JSON.stringify(told),
  );
  const row = (
    await pool.query("select notified_at, outcome from run_notifications where id = $1", [run2.id])
  ).rows[0];
  check(
    "and marked, with its outcome",
    !!row.notified_at && row.outcome.email === "sent" && row.outcome.push === 1,
    JSON.stringify(row),
  );

  // ── what the worker may not do ──
  const t1 = await asWorker("update run_notifications set title = 'x' where id = $1", [run2.id]);
  check(
    "the worker cannot change what a run is",
    !!t1.error && /permission denied/.test(t1.error),
    t1.error ?? "",
  );
  const t2 = await asWorker("update run_notifications set outcome = '{}' where id = $1", [run2.id]);
  check(
    "a run told about is history to the worker",
    t2.error === null && t2.count === 0,
    t2.error ?? `${t2.count} rows`,
  );
  const t3 = await asWorker(
    "insert into run_notifications (project_id, user_id, kind, title, link, attempt_ids) values ($1, $2, 'film', 'x', 'https://x', $3::uuid[])",
    [projectId, dev.id, attempts],
  );
  check("the worker cannot record runs", !!t3.error && /permission denied/.test(t3.error), t3.error ?? "");
  const t4 = await asWorker(
    "update push_subscriptions set endpoint = 'https://evil.example' where endpoint = $1",
    [endpoint],
  );
  check(
    "the worker cannot change a device",
    !!t4.error && /permission denied/.test(t4.error),
    t4.error ?? "",
  );

  // ── 0080: an episode video (a render, not clip tries) ──
  const ep = data.episodes[0]!;
  const hex = "a".repeat(64);
  renderId = (
    await pool.query(
      `insert into episode_renders (project_id, episode_id, edit_id, number, edit_revision, manifest,
         manifest_fingerprint, state_fingerprint, profile, profile_id, output_filename, status, segments_total,
         segments_done, started_at, heartbeat_at)
       values ($1, $2, gen_random_uuid(), (select coalesce(max(number), 0) + 1 from episode_renders where episode_id = $2),
         0, '{"segments": []}', $3, $3, '{}', 'notify-test', 'notify-test.mp4', 'queued', 4, 0, null, null)
       returning id`,
      [projectId, ep.id, hex],
    )
  ).rows[0].id;
  const renderRun = await owner.createRun({
    ...run,
    kind: "render",
    title: "Notify test: filming",
    attemptIds: [],
    renderId,
  });
  check("the owner records a run for a render (no clip tries)", renderRun.renderId === renderId);
  const r0 = emails.length;
  await notifier.check();
  check(
    "nothing is said while the video is being made",
    emails.length === r0,
    `${emails.length - r0} emails`,
  );
  // through its lifecycle as the render worker would move it: making parts, then an error
  await pool.query(
    "update episode_renders set status = 'rendering_segments', started_at = now(), heartbeat_at = now() where id = $1",
    [renderId],
  );
  await pool.query(
    "update episode_renders set status = 'failed', failed_at = now(), error_code = 'test', error_message = 'test' where id = $1",
    [renderId],
  );
  await notifier.check();
  await notifier.check();
  const said = emails.slice(r0).map((e) => e.subject);
  check(
    "told once that the video could not be made",
    said.length === 1 && said[0] === "Notify test: filming could not be made",
    JSON.stringify(said),
  );
  const t5 = await asWorker("select manifest from episode_renders where id = $1", [renderId]);
  check(
    "the worker cannot read a render's manifest",
    !!t5.error && /permission denied/.test(t5.error),
    t5.error ?? "",
  );
  const t6 = await asWorker("update episode_renders set status = 'queued' where id = $1", [renderId]);
  check(
    "the worker cannot change a render",
    !!t6.error && /permission denied/.test(t6.error),
    t6.error ?? "",
  );
  const t7 = await pool
    .query(
      "insert into run_notifications (project_id, user_id, kind, title, link, attempt_ids) values ($1, $2, 'render', 'Notify test: filming', 'https://x', '{}')",
      [projectId, dev.id],
    )
    .then(() => null)
    .catch((e: Error) => e.message);
  check(
    "a run with neither clip tries nor a render is refused",
    !!t7 && /attempt_ids_check/.test(t7),
    t7 ?? "",
  );

  // ── a device the push service no longer knows ──
  gone.add(endpoint);
  await owner.createRun({ ...run, attemptIds: [attempts[1]!] });
  await notifier.check();
  check("a gone device is removed", !(await owner.hasPush(endpoint)));
} catch (e) {
  check("ran to the end", false, (e as Error).stack ?? String(e));
} finally {
  await pool
    .query("delete from run_notifications where title = 'Notify test: filming'")
    .catch(() => undefined);
  if (endpoints.length)
    await pool.query("delete from push_subscriptions where endpoint = any($1)", [endpoints]);
  if (attempts.length)
    await pool.query("delete from generation_attempts where id = any($1::uuid[])", [attempts]);
  if (renderId)
    await pool.query("delete from episode_renders where id = $1", [renderId]).catch(() => undefined);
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
