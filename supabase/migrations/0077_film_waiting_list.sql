-- 0077: the Film waiting list on the server (docs/film-waiting-list.md).
--
--   * generation_jobs.waiting_for_slot: a clip the creator confirmed (at its price) that waits for one of the
--     project's slots. It is created now, with its frozen request, but its next_run_at is far in the future, so no
--     worker claims it. The worker releases waiting jobs (waiting_for_slot := false, next_run_at := now), each
--     project's oldest first, as far as the project has free slots, in the same transaction as its claim. Before
--     this, the waiting list lived in the open Film page and filming stopped when the page was closed or reloaded.
--   * A waiting job is not counted against the project's active limit (the app's count adds `not waiting_for_slot`).
--   * Cancelling a waiting job (Stop) is the ordinary queued -> cancelled: it never reached a provider, nothing is
--     charged. A job leaving `queued` stops waiting (the trigger below), and a released job never waits again.
--
-- Grant: the worker role may now update waiting_for_slot (it already updates next_run_at); nothing else changes. RLS
-- is unchanged: the owner policy covers the new column, and the worker's update policy is limited to active jobs.
-- Additive: existing rows get false and behave exactly as before.

alter table generation_jobs add column if not exists waiting_for_slot boolean not null default false;

-- the worker's release reads each project's waiting jobs in order
create index if not exists generation_jobs_waiting_idx
  on generation_jobs (project_id, created_at)
  where waiting_for_slot and status = 'queued';

grant update (waiting_for_slot) on generation_jobs to prism_generation_worker;

create or replace function guard_generation_job_waiting() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.waiting_for_slot and new.status <> 'queued' then
      raise exception 'only a queued generation job can wait for a slot' using errcode = '23514';
    end if;
    return new;
  end if;
  if new.waiting_for_slot and not old.waiting_for_slot then
    raise exception 'generation job % was already released from the waiting list', old.id using errcode = '23514';
  end if;
  -- a job that leaves `queued` (started, cancelled, failed) is no longer waiting
  if new.status <> 'queued' then
    new.waiting_for_slot := false;
  end if;
  return new;
end;
$$;

drop trigger if exists generation_jobs_waiting_guard on generation_jobs;
create trigger generation_jobs_waiting_guard
  before insert or update on generation_jobs
  for each row execute function guard_generation_job_waiting();
