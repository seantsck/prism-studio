-- 0080: tell the creator when an episode video (a render) is done (docs/run-notifications.md).
--
-- A render is not a generation job, so a run notification can now point at one render instead of clip tries:
--   * run_notifications.render_id (nullable): the render this run is about; its attempt_ids are then empty.
--   * kind 'render' is allowed.
--   * the generation worker (which sends every notification) may read a render's status and times only, never its
--     manifest, output or anything else, so it can tell "ready", "could not be made" and "nothing has moved".
--
-- Nothing existing changes: every current row keeps its attempt ids and its kind; no other grant or policy changes.

alter table run_notifications
  add column if not exists render_id uuid references episode_renders (id) on delete cascade;

alter table run_notifications drop constraint if exists run_notifications_attempt_ids_check;
alter table run_notifications
  add constraint run_notifications_attempt_ids_check
  check (
    cardinality(attempt_ids) <= 1000
    and (render_id is not null or cardinality(attempt_ids) >= 1)
  );

alter table run_notifications drop constraint if exists run_notifications_kind_check;
alter table run_notifications
  add constraint run_notifications_kind_check
  check (kind in ('film', 'pictures', 'redo', 'voices', 'sound', 'music', 'backgrounds', 'looks', 'places', 'cast',
                  'render'));

-- ── the generation worker: a render's status and times, nothing else ──
grant select (id, status, created_at, started_at, heartbeat_at, completed_at, failed_at)
  on episode_renders to prism_generation_worker;
drop policy if exists episode_renders_notifier_select on episode_renders;
create policy episode_renders_notifier_select on episode_renders for select to prism_generation_worker
  using (true);
