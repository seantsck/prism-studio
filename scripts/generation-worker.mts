// Prism Studio generation worker (runs OUTSIDE Next.js; deployable to any host that can run Node).
//   npm run worker:generation                      run until SIGINT/SIGTERM
//   npm run worker:generation -- --until-idle      process everything due, then exit (CI / one-shot)
//   npm run worker:generation -- --once            a single tick (claim + one step per job), then exit
//   npm run worker:generation -- --dry-run         show what is due without claiming or calling providers
//   npm run worker:generation:container            same, for a container (env from the platform, no .env.local)
//
// Container liveness (Phase 5A.1, Vercel Daemons): set PRISM_STUDIO_WORKER_HEALTH_PORT to serve GET /healthz (200 while
// the worker loop keeps completing iterations, 503 when it has been stuck for PRISM_STUDIO_WORKER_HEALTH_STALE_MS,
// default 10 minutes). The body holds counts and ages only.
//
// It claims jobs through Postgres (FOR UPDATE SKIP LOCKED + leases), drives provider adapters, ingests
// outputs into Prism's private Storage, and records every transition. Credentials come from the
// environment ONLY; nothing secret is printed.
import pg from "pg";
import { PostgresGenerationData } from "../src/data/generation-postgres";
import { readGenerationConfig } from "../src/generation/config";
import { consoleLogger } from "../src/generation/log";
import { createRegistry, providerDisclosure } from "../src/generation/registry";
import { createOutputSink, SinkConfigError } from "../src/generation/sink";
import { RunNotifier, sendersFromEnv } from "../src/generation/run-notifier";
import {
  PICTURE_CHECK_SECRET_ENV,
  PictureChecker,
  readPictureCheckerConfig,
} from "../src/generation/picture-checker";
import { PostgresPictureChecks } from "../src/data/picture-checks";
import { SdkOpenAITransport } from "../src/continuity/providers/openai/sdk-transport";
import { GenerationWorker } from "../src/generation/worker";
import { PostgresRunNotifications } from "../src/data/run-notifications";
import { healthPortFrom, startLivenessServer, WorkerLiveness } from "../src/lib/worker-health";
import { WORKER_ROLE } from "./lib/worker-role-spec.mjs";
import { resolveTarget, assertProjectRef, installRedactingHandlers, printBanner } from "./lib/safety.mjs";

installRedactingHandlers();

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const once = args.has("--once");
const untilIdle = args.has("--until-idle");
const production = process.env.NODE_ENV === "production";

// ── which database credential? Fail CLOSED: the dedicated least-privilege role, or an explicit dev opt-in. ──
let url: string;
let preamble = "begin";
let dbMode: string;
if (process.env.PRISM_STUDIO_WORKER_DB_URL) {
  url = process.env.PRISM_STUDIO_WORKER_DB_URL;
  assertProjectRef(url, "PRISM_STUDIO_WORKER_DB_URL");
  dbMode = `dedicated role ${WORKER_ROLE} (PRISM_STUDIO_WORKER_DB_URL)`;
} else if (!production && process.env.PRISM_STUDIO_WORKER_DEV_ASSUME_ROLE === "1") {
  // DEV/TEST: the admin connection, but every statement runs as the least-privilege role (SET LOCAL ROLE).
  url = process.env.SUPABASE_DB_URL ?? "";
  assertProjectRef(url, "SUPABASE_DB_URL");
  preamble = `begin; set local role ${WORKER_ROLE}`;
  dbMode = `${WORKER_ROLE} via SET ROLE on the admin connection (development)`;
} else if (!production && process.env.PRISM_STUDIO_WORKER_DEV_ADMIN_DB === "1") {
  url = process.env.SUPABASE_DB_URL ?? "";
  assertProjectRef(url, "SUPABASE_DB_URL");
  console.warn("WARNING: running the worker on the ADMIN database credential (development only).");
  dbMode = "ADMIN credential (development opt-in)";
} else {
  console.error(
    "PRISM_STUDIO_WORKER_DB_URL is not set. The generation worker never falls back to the admin database " +
      "credential. Provision the role (npm run worker:db:provision) and set PRISM_STUDIO_WORKER_DB_URL on the " +
      "worker host. Development only: PRISM_STUDIO_WORKER_DEV_ASSUME_ROLE=1.",
  );
  process.exit(2);
}
if (process.env.PRISM_STUDIO_PERSISTENCE === "memory") {
  throw new Error("The worker needs PRISM_STUDIO_PERSISTENCE=supabase (memory mode has no shared state).");
}
printBanner({
  mode: `generation worker${dryRun ? " (dry run)" : once ? " (single tick)" : untilIdle ? " (until idle)" : ""}`,
  url,
});

const config = readGenerationConfig(process.env);
const registry = createRegistry(process.env, config);
const pool = new pg.Pool({
  connectionString: url,
  ssl: { rejectUnauthorized: false },
  max: config.worker.concurrency + 2,
});

// ── startup self-check: the role really is the dedicated one, and what is enabled ──
{
  const c = await pool.connect();
  try {
    await c.query(preamble);
    const who = (await c.query("select current_user as u")).rows[0].u as string;
    if (dbMode.startsWith("dedicated") || dbMode.includes("SET ROLE")) {
      if (who !== WORKER_ROLE) {
        console.error(
          `The worker connection runs as a different database role than ${WORKER_ROLE}; refusing.`,
        );
        await c.query("rollback");
        c.release();
        await pool.end();
        process.exit(2);
      }
    }
    await c.query("rollback");
  } finally {
    c.release();
  }
}
const available = registry.availability();
console.log(`DB role:           ${WORKER_ROLE} — ${dbMode}`);
console.log(`Supabase project:  ${resolveTarget().ref}`);
const disclosure = providerDisclosure(
  registry.adapters().map((a) => a.info()),
  config.enabledProviders,
);
console.log(`REAL providers enabled:       ${disclosure.real.join(", ") || "(none)"}`);
console.log(
  `LOCAL TEST providers enabled: ${disclosure.localTest.join(", ") || "(none)"}${
    disclosure.localTest.length
      ? " (free, in-process; used ONLY by jobs that name them, never as a fallback)"
      : ""
  }`,
);
for (const m of available) {
  const credential =
    m.kind === "mock" ? "n/a (free)" : m.missingConfig.length === 0 ? "configured" : "MISSING";
  console.log(
    `  ${m.provider}/${m.modelId}: ${m.enabled ? "enabled" : "disabled"}, credential ${credential}${
      m.kind === "real" && !m.paidGenerationEnabled ? ", paid generation OFF" : ""
    }${m.available ? " → usable" : ""}`,
  );
}
console.log(`Paid generation:   ${config.paid.enabled ? "ENABLED" : "disabled"}`);
console.log(
  `Max generation spend: ${config.paid.maxUsd == null ? "not set (paid generation blocked)" : `$${config.paid.maxUsd.toFixed(2)}`}`,
);

const store = new PostgresGenerationData(pool, preamble);

if (dryRun) {
  const due = await pool.query(
    `select status, count(*)::int as n from generation_jobs
     where status in ('queued','submitting','submitted','processing','ingesting','cancel_requested')
       and next_run_at <= now() group by status order by status`,
  );
  console.log("due jobs:", due.rows.length ? due.rows : "none");
  await pool.end();
  process.exit(0);
}

let sink;
try {
  // The dev-only test-user sink additionally needs PRISM_STUDIO_WORKER_DEV_STORAGE=1 (never in production).
  const sinkEnv = { ...process.env };
  sink = await createOutputSink(sinkEnv, "supabase");
  console.log(`Storage:           ${sink.name} (private bucket ${sink.bucket})`);
} catch (err) {
  if (err instanceof SinkConfigError) {
    console.error(`Storage is not configured for this worker: ${err.message}`);
    await pool.end();
    process.exit(2);
  }
  throw err;
}

const worker = new GenerationWorker({ store, registry, sink, config, logger: consoleLogger });
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`${signal}: finishing in-flight work, then exiting`);
    controller.abort();
  });
}

if (once) {
  const n = await worker.tick();
  console.log(`processed ${n} job step(s)`);
} else if (untilIdle) {
  // Jobs poll providers on a cadence, so "idle" = nothing active remains (or the safety limit is hit).
  const deadline = Date.now() + 15 * 60_000;
  while (!controller.signal.aborted && Date.now() < deadline) {
    const n = await worker.tick();
    const active = await pool.query(
      `select count(*)::int as n from generation_jobs
       where status in ('queued','submitting','submitted','processing','ingesting','cancel_requested')`,
    );
    if (active.rows[0].n === 0) break;
    if (n === 0) await new Promise((r) => setTimeout(r, config.worker.idlePollMs));
  }
} else {
  const healthPort = healthPortFrom(process.env.PRISM_STUDIO_WORKER_HEALTH_PORT);
  const liveness = new WorkerLiveness({
    staleAfterMs: Number(process.env.PRISM_STUDIO_WORKER_HEALTH_STALE_MS) || 10 * 60_000,
  });
  const health = healthPort === null ? null : await startLivenessServer(liveness, healthPort);
  if (health) console.log(`liveness:          GET /healthz on port ${healthPort}`);
  // run notifications (docs/run-notifications.md): email and/or push when a long run is done, if their keys are set
  const senders = await sendersFromEnv(process.env);
  console.log(
    `Run notifications: email ${senders.email ? "configured" : "not configured"}, push ${senders.push ? "configured" : "not configured"}`,
  );
  const notifier = new RunNotifier(new PostgresRunNotifications(pool, preamble), senders, consoleLogger);
  // picture checks (docs/picture-checks.md): their own OpenAI key (never the Story worker's), off unless switched on
  const checkConfig = readPictureCheckerConfig(process.env);
  const checkKey = process.env[PICTURE_CHECK_SECRET_ENV]?.trim();
  console.log(
    `Picture checks:    ${checkConfig.enabled ? (checkKey ? `ON (up to $${checkConfig.maxUsdPerCheck.toFixed(4)} a check)` : "on, but the AI key is MISSING") : "off"}`,
  );
  const checker = new PictureChecker(
    new PostgresPictureChecks(pool, preamble),
    (path) => sink.get(path),
    checkConfig.enabled && checkKey ? new SdkOpenAITransport({ apiKey: checkKey }) : null,
    checkConfig,
    consoleLogger,
  );
  console.log(`worker ${worker.workerId} running; Ctrl+C to stop`);
  await worker.run(controller.signal, (e) => {
    liveness.beat(e);
    // never awaited by the loop: a slow email never holds up generation work
    void notifier.maybeCheck();
    void checker.maybeCheck();
  });
  await new Promise<void>((resolve) => (health ? health.close(() => resolve()) : resolve()));
}

await pool.end();
console.log("worker stopped");
