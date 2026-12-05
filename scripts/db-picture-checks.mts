// Picture checks on a real database (migration 0081, docs/picture-checks.md).
//   npm run db:picture-checks
//
// The owner asks for a check (RLS as the dev user); the worker's checker, on the worker role's own login (or SET ROLE
// when none is configured), runs it against a stand-in model (nothing is sent anywhere). It proves:
//   • the owner sees and writes only their own checks and settings; another user sees and forges nothing;
//   • the worker claims a queued check, reads exactly the images it names (and no other asset), writes only its
//     execution columns, and can no longer touch a finished check;
//   • the worker cannot ask for a check, nor read a project's other assets.
// Rows it creates are removed afterwards. Never touches another project.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { AdminRepository, rlsPreamble } from "../src/data/postgres-repository";
import { PostgresPictureChecks } from "../src/data/picture-checks";
import type { PictureCheckBrief } from "../src/domain/picture-check";
import { PictureChecker } from "../src/generation/picture-checker";
import { assertDevUserExists, readDevUserEnv } from "./lib/dev-user.mjs";
import { startScript } from "./lib/safety.mjs";
import { WORKER_ROLE } from "./lib/worker-role-spec.mjs";

const dev = readDevUserEnv();
startScript({
  mode: `picture check tests (owner + ${WORKER_ROLE}; rows created, then removed; nothing is sent)`,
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

const admin = new AdminRepository(pool, dev.id);
const owner = new PostgresPictureChecks(pool, rlsPreamble({ sub: dev.id }));
const stranger = new PostgresPictureChecks(pool, rlsPreamble({ sub: randomUUID() }));
const worker = new PostgresPictureChecks(workerPool, WORKER_PREAMBLE);
const quiet = {
  info: () => undefined,
  warn: (f: unknown) => console.log("warn", JSON.stringify(f)),
  error: () => undefined,
};
let projectId = "";
const stood: string[] = [];

async function asWorker(sql: string, params: unknown[] = []) {
  const c = await workerPool.connect();
  try {
    await c.query(WORKER_PREAMBLE);
    const r = await c.query(sql, params);
    return { rows: r.rows, count: r.rowCount ?? 0, error: null as string | null };
  } catch (e) {
    return { rows: [], count: 0, error: (e as Error).message };
  } finally {
    await c.query("rollback").catch(() => undefined);
    c.release();
  }
}

try {
  const data = (await admin.loadProject("ojousama"))!;
  projectId = data.project.id;
  const shot = data.shots[0]!;
  // the seed's images have no stored file: three get a stand-in path for the test (put back afterwards)
  const images = data.assets.filter((a) => a.type === "image").slice(0, 3);
  if (images.length < 3) throw new Error("the seed project needs at least 3 image assets");
  for (const a of images.filter((x) => !x.objectPath)) {
    await pool.query(`update assets set object_path = $2 where id = $1`, [
      a.id,
      `${projectId}/${a.id}/test.png`,
    ]);
    stood.push(a.id);
  }
  const [frame, ref, other] = images as [(typeof images)[0], (typeof images)[0], (typeof images)[0]];
  const brief: PictureCheckBrief = {
    v: 1,
    shotCode: shot.shotCode,
    moment: "db test",
    style: "anime",
    drawn: true,
    people: [{ name: "Yumeko", outfit: null, refs: [0] }],
    speaker: null,
    place: null,
    refLabels: ["Yumeko: main reference picture"],
  };
  const newCheck = {
    projectId,
    userId: dev.id,
    shotId: shot.id,
    frameAssetId: frame.id,
    referenceAssetIds: [ref.id],
    brief,
    estimateUsd: 0.0015,
  };

  // ── the owner's side ──
  check("the owner asks for a check", (await owner.request([newCheck])) === 1);
  check(
    "the owner sees it",
    (await owner.list(projectId)).some((c) => c.status === "queued"),
  );
  check("another user sees none of it", (await stranger.list(projectId)).length === 0);
  const forged = await stranger
    .request([newCheck])
    .then(() => "inserted")
    .catch((e: Error) => e.message);
  check("another user cannot ask for a check for this owner", /row-level security/.test(forged), forged);
  await owner.setAuto(projectId, dev.id, true);
  check("the owner turns automatic checks on", await owner.autoOn(projectId));
  check("another user reads it as off", !(await stranger.autoOn(projectId)));

  // ── the worker's side ──
  const ins = await asWorker(
    `insert into picture_checks (project_id, user_id, shot_id, frame_asset_id, brief, estimate_usd)
     values ($1, $2, $3, $4, '{}'::jsonb, 0)`,
    [projectId, dev.id, shot.id, frame.id],
  );
  check(
    "the worker cannot ask for a check",
    !!ins.error && /permission denied/.test(ins.error),
    ins.error ?? "",
  );
  const before = await asWorker(`select id from assets where id = any($1::uuid[])`, [
    [frame.id, ref.id, other.id],
  ]);
  check(
    "the worker reads the images a queued check names, and no other asset",
    before.rows.length === 2 && !before.rows.some((r) => r.id === other.id),
    JSON.stringify(before.rows),
  );
  const sentImages: number[] = [];
  const checker = new PictureChecker(
    worker,
    async () => new Uint8Array([1, 2, 3]),
    {
      create: async (req) => {
        sentImages.push(req.input[0]!.content.filter((p) => p.type === "input_image").length);
        return {
          text: JSON.stringify({
            style_matches: "no",
            style_note: "photographic",
            people_seen: 1,
            single_image: true,
            characters: [
              { name: "Yumeko", present: "yes", same_person: "yes", outfit_matches: "unsure", note: "" },
            ],
            speaker_visible: "no_speaker",
            lettering: false,
            other_problems: [],
          }),
          status: "completed",
          incompleteReason: null,
          refusal: null,
          usage: {
            inputTokens: 5000,
            outputTokens: 300,
            reasoningTokens: 0,
            cachedTokens: 0,
            totalTokens: 5300,
          },
          responseId: null,
          modelVersion: "stand-in",
        };
      },
    },
    { enabled: true, maxUsdPerCheck: 0.02 },
    quiet,
    async () => null,
    0,
  );
  check("the worker runs the check", (await checker.round()) === 1);
  check("it sent the picture and its reference", sentImages[0] === 2, String(sentImages));
  const done = (await owner.list(projectId))[0]!;
  check(
    "the owner sees what was found, with its cost",
    done.status === "done" &&
      done.verdict === "needs_a_look" &&
      done.result?.problems[0]?.kind === "style" &&
      Math.abs((done.costUsd ?? 0) - 0.00065) < 1e-9,
    JSON.stringify(done),
  );
  const after = await asWorker(`select id from assets where id = any($1::uuid[])`, [[frame.id, ref.id]]);
  check(
    "a finished check no longer opens its images to the worker",
    after.rows.length === 0,
    JSON.stringify(after.rows),
  );
  const touch = await asWorker(`update picture_checks set verdict = 'looks_right' where id = $1`, [done.id]);
  check(
    "the worker can no longer change a finished check",
    touch.count === 0 && !touch.error,
    touch.error ?? "",
  );
  const brief2 = await asWorker(`update picture_checks set brief = '{}'::jsonb where project_id = $1`, [
    projectId,
  ]);
  check(
    "the worker cannot change what a check asks",
    !!brief2.error && /permission denied/.test(brief2.error),
    brief2.error ?? "",
  );

  // ── stopping ──
  await owner.request([newCheck]);
  check("the owner stops what has not started", (await owner.stopQueued(projectId)) === 1);
  check("nothing is left for the worker", (await checker.round()) === 0);
} catch (e) {
  check("ran to the end", false, (e as Error).stack ?? String(e));
} finally {
  if (projectId) {
    await pool.query("delete from picture_checks where project_id = $1", [projectId]).catch(() => undefined);
    await pool
      .query("delete from picture_check_settings where project_id = $1", [projectId])
      .catch(() => undefined);
  }
  if (stood.length)
    await pool.query(`update assets set object_path = null where id = any($1::uuid[])`, [stood]);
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
