import type { RenderMachine } from "./sandbox-dispatcher";

/**
 * One render machine (docs/render-sandbox.md): a fresh Vercel Sandbox that installs ffmpeg and the CJK title fonts,
 * checks them (the same health check the render daemon runs at startup), and runs the ordinary render worker ONCE
 * (PRISM_STUDIO_RENDER_ONCE=1) with several pieces at once. It is stopped when that command ends, whatever happened.
 *
 * Authorisation: inside a Vercel daemon the SDK uses the daemon's own rotating OIDC token (no access token is stored).
 * Credentials: the machine's worker command receives ONLY the render worker's own environment (its database login and
 * its Storage key, plus the public project identity), for the life of that command; nothing else of the daemon's.
 */

export interface RenderMachineOptions {
  /** the bundled worker and health check, built from this daemon's own code (scripts/lib/render-bundle.mts) */
  bundle: { worker: string; health: string };
  /** the render worker's own environment, passed to the worker command only */
  workerEnv: Record<string, string>;
  vcpus: number;
  /** pieces made at once inside the machine */
  pieceConcurrency: number;
  /** the machine's hard limit (a render that runs longer is stopped; its lease lets the next machine take over) */
  timeoutMs: number;
  logger: (line: string) => void;
}

const DIR = "/tmp/prism-render";

export async function launchRenderMachine(o: RenderMachineOptions): Promise<RenderMachine> {
  // loaded only here, on the dispatcher: the machine's own bundle never needs (or carries) the Sandbox SDK
  const { Sandbox } = await import("@vercel/sandbox");
  const sandbox = await Sandbox.create({
    resources: { vcpus: o.vcpus },
    timeout: o.timeoutMs,
    persistent: false,
    tags: { purpose: "prism-render" },
  });
  const name = sandbox.name;
  o.logger(`machine ${name} started (${o.vcpus} vCPUs)`);
  const done = (async () => {
    try {
      await sandbox.runCommand({ cmd: "mkdir", args: ["-p", DIR] });
      await sandbox.writeFiles([
        { path: `${DIR}/render-worker.mjs`, content: o.bundle.worker },
        { path: `${DIR}/render-health.mjs`, content: o.bundle.health },
      ]);
      const setup = await sandbox.runCommand({
        cmd: "bash",
        args: [
          "-lc",
          "export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq --no-install-recommends ffmpeg fonts-noto-cjk >/dev/null",
        ],
        sudo: true,
      });
      if (setup.exitCode !== 0)
        throw new Error(`installing ffmpeg and fonts failed (exit ${setup.exitCode})`);
      const health = await sandbox.runCommand({ cmd: "node", args: ["render-health.mjs"], cwd: DIR });
      if (health.exitCode !== 0) {
        o.logger(`machine ${name} health check failed:\n${(await health.output("both")).slice(-2000)}`);
        throw new Error("the machine's health check failed");
      }
      const run = await sandbox.runCommand({
        cmd: "node",
        args: ["render-worker.mjs"],
        cwd: DIR,
        env: {
          ...o.workerEnv,
          PRISM_STUDIO_RENDER_ONCE: "1",
          PRISM_STUDIO_RENDER_PIECE_CONCURRENCY: String(o.pieceConcurrency),
          PRISM_STUDIO_RENDER_WORKER_NAME: `render-machine-${name}`,
        },
        detached: true,
      });
      for await (const line of run.logs()) {
        const text = line.data.trimEnd();
        if (text) o.logger(`machine ${name}: ${text}`);
      }
      const end = await run.wait();
      o.logger(`machine ${name} finished (exit ${end.exitCode})`);
    } finally {
      await sandbox.stop().catch(() => undefined);
    }
  })();
  return { done };
}
