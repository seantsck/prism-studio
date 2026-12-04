// The render worker and its health check as two self-contained files (docs/render-sandbox.md): a render machine has
// Node and ffmpeg but not this repository, so the dispatcher bundles its OWN code (the same commit it runs) at startup
// and writes these two files into each machine. Nothing is downloaded from anywhere else.
import { readFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export async function bundleRenderWorker(root = process.cwd()): Promise<{ worker: string; health: string }> {
  // loaded here, not at the top: this module is part of the worker, and a machine has no esbuild
  const { build } = await import("esbuild");
  const out = await mkdtemp(path.join(tmpdir(), "prism-render-bundle-"));
  await build({
    entryPoints: {
      "render-worker": path.join(root, "scripts/render-worker.mts"),
      "render-health": path.join(root, "scripts/render-health.mts"),
    },
    outdir: out,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    tsconfig: path.join(root, "tsconfig.json"),
    // pg's optional native binding and the Sandbox SDK itself are never used on a machine
    external: ["pg-native", "@vercel/sandbox", "esbuild"],
    // ESM bundles of CommonJS packages call require(); give them one
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
    logLevel: "silent",
  });
  return {
    worker: await readFile(path.join(out, "render-worker.mjs"), "utf8"),
    health: await readFile(path.join(out, "render-health.mjs"), "utf8"),
  };
}
