# Renders on their own machines (Vercel Sandbox)

**Status:** implemented, behind `PRISM_STUDIO_RENDER_IN_SANDBOX` (off = the render daemon renders itself, as before).

## Why

The always-on render daemon makes one video at a time with about one CPU: episode 1 (155 parts) took ~45 minutes of
part-making, and a second video waits for the first. A machine per render scales with the number of renders, costs
nothing while nobody renders, and gives each render 8 CPUs.

## How

```
render daemon (dispatcher)                      one Vercel Sandbox per render
──────────────────────────                      ─────────────────────────────
every 5 s: claimable renders? ──start──▶ apt-get ffmpeg + fonts-noto-cjk (~20 s)
  (queued, or active with an                     node render-health.mjs   (16 checks + a smoke render)
   expired lease)                                node render-worker.mjs   (PRISM_STUDIO_RENDER_ONCE=1)
                                                   claims ONE render through the ordinary lease,
                                                   makes 6 pieces at once, joins, uploads, completes
◀──────────── log lines ─────────────────────────  exits → the dispatcher stops the machine
```

- **Same render path.** The machine runs the ordinary render worker (`src/render/worker.ts`), bundled from the
  daemon's own code at startup (`scripts/lib/render-bundle.mts`, esbuild, ~2 MB, no `node_modules` needed). Rows,
  leases, the segment cache, progress, the progress bar and the notification are unchanged.
- **Several pieces at once.** `pieceConcurrency` (default 1; machines 6): sources are fetched once and removed when
  the last piece using them finishes; progress is the count of finished pieces, written in order.
- **Never two machines for one render.** A machine started less than 4 minutes ago counts against the queue
  (`src/render/sandbox-dispatcher.ts`); a render whose machine dies is claimed again when its 10-minute lease expires.
- **Never stalls.** If a machine cannot be started (Sandbox unavailable), the dispatcher renders that one itself.

## Credentials

- **Starting machines:** the daemon's own rotating Vercel OIDC token (daemons get `VERCEL_OIDC_TOKEN_FILE`; the
  Sandbox SDK reads it). No Vercel access token is created or stored. Machines belong to the workers project.
- **Inside a machine:** only the worker command receives the render worker's own environment (its database login
  `PRISM_STUDIO_RENDER_WORKER_DB_URL`, its Storage key, the public project identity), for the life of that command.
  No generation, Story or provider key ever reaches a machine. The browser never sees any of it.

## Settings (workers project)

| Variable                                | Default      | Meaning                                                      |
| --------------------------------------- | ------------ | ------------------------------------------------------------ |
| `PRISM_STUDIO_RENDER_IN_SANDBOX`        | off          | `1`: the daemon dispatches; anything else: it renders itself |
| `PRISM_STUDIO_RENDER_SANDBOX_MAX`       | 3            | machines at once (each one render)                           |
| `PRISM_STUDIO_RENDER_SANDBOX_VCPUS`     | 8            | CPUs per machine (2 GB memory each)                          |
| `PRISM_STUDIO_RENDER_PIECE_CONCURRENCY` | 6 (machines) | pieces made at once inside a machine                         |

## Cost

Vercel Sandbox on Pro: Active CPU $0.128/hour and Provisioned Memory $0.0212/GB-hour, billed against the plan's
monthly credit first. A 15-minute machine with 8 CPUs and 16 GB is roughly $0.25 + $0.08. Nothing is billed while no
render runs. Once proven, the render daemon only dispatches and can be shrunk (it no longer needs 2 GB).
