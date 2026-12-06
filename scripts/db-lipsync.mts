// Lip sync on the clip on a real database (docs/lip-sync-dub.md).
//   npm run db:lipsync
//
// A stand-in clip of a seed shot is created through the owner's path (RLS as the dev user) and marked finished; a
// lip sync of it is then prepared and queued exactly as the Film page does (Sync Labs enabled with a placeholder key:
// nothing is sent anywhere, nothing is claimed or run). It proves:
//   • the database accepts the dub: a Shot clip attempt with request modality lip_sync, on the waiting list;
//   • the worker may read exactly the clip and the recorded line it names, and no other asset;
//   • approving the finished dub supersedes the clip it was made from (which stays in the Shot's history).
// Rows it creates are removed afterwards. Never touches another project.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { PostgresGenerationData } from "../src/data/generation-postgres";
import { AdminRepository, rlsPreamble } from "../src/data/postgres-repository";
import type { GenerationAttempt } from "../src/domain/schemas";
import { readGenerationConfig } from "../src/generation/config";
import { lipSyncSourceOf, prepareLipSync } from "../src/generation/lipsync-submission";
import { createRegistry } from "../src/generation/registry";
import { prepareSubmission } from "../src/generation/submission";
import { assertDevUserExists, readDevUserEnv } from "./lib/dev-user.mjs";
import { startScript } from "./lib/safety.mjs";
import { WORKER_ROLE } from "./lib/worker-role-spec.mjs";

const dev = readDevUserEnv();
startScript({
  mode: `lip sync tests (owner + ${WORKER_ROLE}; rows created, then removed; nothing is sent)`,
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

const results: Array<[string, boolean, string]> = [];
const check = (name: string, ok: boolean, detail = "") => results.push([name, ok, detail]);

const env = {
  NODE_ENV: "test",
  PRISM_STUDIO_MOCK_STAGE_DELAY_MS: "0",
  PRISM_STUDIO_GENERATION_PROVIDERS: "mock,sync",
  PRISM_STUDIO_PROVIDER_SYNC_API_KEY: "placeholder-never-sent",
  PRISM_STUDIO_ALLOW_PAID_GENERATION: "true",
  PRISM_STUDIO_MAX_GENERATION_USD: "2",
};
const config = readGenerationConfig(env);
const registry = createRegistry(env, config);
const admin = new AdminRepository(pool, dev.id);
const ownerGen = new PostgresGenerationData(pool, rlsPreamble({ sub: dev.id }));
const workerStore = new PostgresGenerationData(workerPool, WORKER_PREAMBLE);
const created: string[] = [];

try {
  const data = (await admin.loadProject("ojousama"))!;
  const shot = data.shots.find((s) => s.shotCode === "3A") ?? data.shots[0]!;
  const assets = data.assets;
  const clipAsset = assets.find((a) => a.type === "video") ?? assets[0]!;
  const lineAsset = assets.find((a) => a.type === "audio") ?? assets.find((a) => a.id !== clipAsset.id)!;
  const otherAsset = assets.find((a) => a.id !== clipAsset.id && a.id !== lineAsset.id)!;

  // ── a stand-in clip of the shot, through the owner's path, then marked finished ──
  const key = `lipsync-src-${randomUUID()}`;
  const args = { data, shotId: shot.id, registry, provider: "mock", modelId: "mock-video-1", userId: dev.id, idempotencyKey: key, config };
  const first = prepareSubmission({ ...args, acknowledged: [] });
  const ack = first.evaluation.compatibility?.ignoredFeatures.map((f) => f.id) ?? [];
  const p = prepareSubmission({ ...args, acknowledged: ack });
  if (!p.input) throw new Error(`gate: ${JSON.stringify(p.evaluation.gate.blockers)}`);
  const src = await ownerGen.createAttemptWithJob({ ...p.input, allowConcurrentOnShot: true });
  created.push(src.attempt.id);
  // a finished clip: its job runs and succeeds (the legal path), then its output is set
  for (const status of ["submitting", "ingesting", "succeeded"])
    await pool.query(`update generation_jobs set status = $2, completed_at = case when $2 = 'succeeded' then now() end where attempt_id = $1`, [src.attempt.id, status]);
  await pool.query(
    `update generation_attempts set status = 'succeeded', output_asset_id = $2, duration_ms = 6000 where id = $1`,
    [src.attempt.id, clipAsset.id],
  );
  const source: GenerationAttempt = {
    ...src.attempt,
    status: "succeeded",
    outputAssetId: clipAsset.id,
    durationMs: 6000,
    // the line as filmed (the seed shot may have no recorded take: a stand-in take at 0.5 s)
    packageSnapshot: {
      ...src.attempt.packageSnapshot,
      timing: { segments: [{ kind: "dialogue", audioAssetId: lineAsset.id, startMs: 500, endMs: 2300 }] },
    },
  };

  // ── the dub, prepared and queued as the Film page does ──
  const revision = (await ownerGen.projectRevision("ojousama"))?.revision ?? null;
  const fresh = (await admin.loadProject("ojousama"))!;
  const prepared = prepareLipSync({
    data: fresh,
    shotId: shot.id,
    source,
    registry,
    config,
    userId: dev.id,
    idempotencyKey: `lipsync-${randomUUID()}`,
    expectedProjectRevision: revision,
  });
  check("the dub is prepared (Sync Labs enabled, priced, within the spend limit)", prepared.ok, prepared.ok ? `$${prepared.estimate.amount}` : prepared.reasons.join("; "));
  if (!prepared.ok) throw new Error("not prepared");
  const dub = await ownerGen.createAttemptWithJob({ ...prepared.input, waitForSlot: true });
  created.push(dub.attempt.id);
  const row = (
    await pool.query(
      `select a.provider, a.model, a.modality, a.request_modality, j.waiting_for_slot, j.status
         from generation_attempts a join generation_jobs j on j.attempt_id = a.id where a.id = $1`,
      [dub.attempt.id],
    )
  ).rows[0];
  check(
    "the database accepts it: a Shot clip attempt, Sync Labs, request modality lip_sync, waiting for a slot",
    row?.provider === "sync" && row?.modality === "video" && row?.request_modality === "lip_sync" && row?.waiting_for_slot === true && row?.status === "queued",
    JSON.stringify(row),
  );
  const view = await ownerGen.getAttemptView(dub.attempt.id);
  check("it names the clip it was made from", !!view && lipSyncSourceOf(view.attempt) === src.attempt.id);
  check(
    "it carries the clip's frozen package (so it is out of date exactly when the clip is)",
    view?.attempt.packageFingerprint === src.attempt.packageFingerprint,
  );

  // ── the worker may read exactly the clip and the line ──
  const canRead = async (assetId: string) => !!(await workerStore.findInputAsset(dub.attempt.id, assetId));
  check("the worker may read the clip", await canRead(clipAsset.id));
  check("the worker may read the recorded line", await canRead(lineAsset.id));
  check("the worker may not read another asset of the project", !(await canRead(otherAsset.id)));

  // ── approving the finished dub supersedes the clip it was made from ──
  await ownerGen.reviewAttempt(src.attempt.id, { status: "approved", categories: [], reason: "", notes: "", now: new Date().toISOString() });
  await pool.query(`update generation_jobs set waiting_for_slot = false, next_run_at = now() where attempt_id = $1`, [dub.attempt.id]);
  for (const status of ["submitting", "ingesting", "succeeded"])
    await pool.query(`update generation_jobs set status = $2, completed_at = case when $2 = 'succeeded' then now() end where attempt_id = $1`, [dub.attempt.id, status]);
  await pool.query(`update generation_attempts set status = 'succeeded', output_asset_id = $2, duration_ms = 6000 where id = $1`, [
    dub.attempt.id,
    clipAsset.id,
  ]);
  await ownerGen.reviewAttempt(dub.attempt.id, { status: "approved", categories: [], reason: "", notes: "", now: new Date().toISOString() });
  const approved = (
    await pool.query(`select id, approved from generation_attempts where id = any($1::uuid[])`, [created])
  ).rows as Array<{ id: string; approved: boolean }>;
  check(
    "the dub is now the shot's clip; the clip it came from is kept, no longer approved",
    approved.find((r) => r.id === dub.attempt.id)?.approved === true && approved.find((r) => r.id === src.attempt.id)?.approved === false,
    JSON.stringify(approved),
  );
} catch (err) {
  check("ran to the end", false, (err as Error).message);
} finally {
  if (created.length) await pool.query("delete from generation_attempts where id = any($1::uuid[])", [created]);
  const left = created.length
    ? Number((await pool.query("select count(*) from generation_attempts where id = any($1::uuid[])", [created])).rows[0].count)
    : 0;
  check("its rows are removed afterwards", left === 0, `${left} left`);
  await pool.end();
  if (workerPool !== pool) await workerPool.end();
}

const failed = results.filter(([, ok]) => !ok);
for (const [name, ok, detail] of results) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` (${detail})` : ""}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
