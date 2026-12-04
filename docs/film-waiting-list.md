# The Film waiting list

A project films at most `PRISM_STUDIO_GENERATION_MAX_ACTIVE_PER_PROJECT` clips at once (3). Until this change the
rest of a Film run waited in the open Film page, which sent each shot again as a slot came free; closing or reloading
the page stopped filming (2026-12-04: 5 of ~140 shots filmed, then nothing).

## Now

- **Film** sends every confirmed shot in one request (`filmShots`). Shots that fit in the project's free slots start
  as before. Every other shot is created **now** as a clip try with a job that waits: `generation_jobs.waiting_for_slot`
  is true and its `next_run_at` is `9999-12-31` (`WAITING_RUN_AT`), so no worker claims it, not even an older one.
  Its request is frozen at the price the creator confirmed, like any other clip.
- A waiting job takes **no slot**: the project's active limit and every page's "active" count leave it out
  (`listActiveProjectJobs` without `withWaiting`). The per-minute submit limit does not refuse it either.
- **The worker releases** waiting jobs at the start of each claim, in the same transaction (one worker at a time, by
  an advisory lock): for each project, its oldest waiting jobs, as many as it has free slots. A released job is due at
  once and is claimed like any queued job. Nothing is charged before a clip starts.
- **Stop** cancels waiting jobs like any queued job (`queued → cancelled`, never sent, never charged).
- The Film page only shows: "waiting its turn" comes from the server, on any device. It can be closed.

If something a clip is made from changes while the run is being sent (a clip finishing adds an asset), the rest are
planned again from the project as it is now, never at a higher price than confirmed. A waiting clip keeps the picture
it was asked with; if the shot's picture is changed before it starts, Stop it and film it again.

## Database (0077)

`waiting_for_slot boolean not null default false`; a partial index for the release; the worker role may update that
column (it already updates `next_run_at`). A trigger keeps the flag honest: only a queued job can wait, a job leaving
`queued` stops waiting, and a released job can never wait again. Checked on a disposable database by
`npm run db:film-waiting`.

## Order of rollout

1. Apply 0077 (the app's counts read the column).
2. Merge (web): Film puts the rest on the waiting list.
3. Redeploy the worker: only the new worker releases waiting jobs. Until then they wait, and are not lost.
