-- 0078: telling the creator when a long run is done (docs/run-notifications.md).
--
--   * run_notifications: one row per run the creator wants to hear about (a Film run today): which clip tries belong
--     to it, where to open it, and the owner's email address at the time. The generation worker watches open rows:
--     when every try of the run has finished it sends one email and one push to each of the owner's devices with
--     what came out (done / failed / stopped), and marks the row; when nothing has moved for a long while it says so
--     once. The worker never reads the clip tries themselves, only their jobs' statuses (which it already reads).
--   * push_subscriptions: the browsers / phones the owner turned notifications on in (Web Push endpoints and keys).
--
-- Owner-only, like every creative table: a row is visible and writable only by its user, for a project they own.
-- The worker role (prism_generation_worker) may read both tables, mark a run (its status columns only), mark a new
-- subscription welcomed, and remove a subscription the push service says is gone. It gets no other new privilege. Nothing existing changes; the app
-- reads both tables defensively, so code shipped before this migration only loses the notifications.

create table if not exists run_notifications (
  id                   uuid primary key default gen_random_uuid(),
  project_id           uuid not null references projects (id) on delete cascade,
  user_id              uuid not null references auth.users (id) on delete cascade,
  kind                 text not null check (kind in ('film')),
  title                text not null check (char_length(title) between 1 and 200),
  link                 text not null check (link ~ '^https?://' and char_length(link) <= 500),
  email                text check (email is null or char_length(email) <= 320),
  attempt_ids          uuid[] not null check (cardinality(attempt_ids) between 1 and 1000),
  created_at           timestamptz not null default now(),
  stalled_notified_at  timestamptz,
  finished_at          timestamptz,
  notified_at          timestamptz,
  outcome              jsonb not null default '{}'::jsonb
);
create index if not exists run_notifications_open_idx on run_notifications (created_at) where notified_at is null;
create index if not exists run_notifications_project_idx on run_notifications (project_id, created_at desc);

alter table run_notifications enable row level security;
create policy run_notifications_owner on run_notifications for all to authenticated
  using (user_id = auth.uid() and is_project_owner(project_id))
  with check (user_id = auth.uid() and is_project_owner(project_id));
grant select, insert, update, delete on run_notifications to authenticated;

create table if not exists push_subscriptions (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  endpoint    text not null unique check (endpoint ~ '^https://' and char_length(endpoint) <= 1000),
  p256dh      text not null check (char_length(p256dh) <= 200),
  auth        text not null check (char_length(auth) <= 100),
  label       text not null default '' check (char_length(label) <= 200),
  created_at  timestamptz not null default now(),
  -- when the worker sent "notifications are on" to it (null: not yet), so the creator sees at once that it works
  welcomed_at timestamptz
);
create index if not exists push_subscriptions_user_idx on push_subscriptions (user_id);

alter table push_subscriptions enable row level security;
create policy push_subscriptions_owner on push_subscriptions for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());
grant select, insert, update, delete on push_subscriptions to authenticated;

-- ── the generation worker: watch runs, mark them, drop dead endpoints ──
grant select on run_notifications to prism_generation_worker;
grant update (stalled_notified_at, finished_at, notified_at, outcome) on run_notifications to prism_generation_worker;
create policy run_notifications_worker_select on run_notifications for select to prism_generation_worker
  using (true);
-- a run already told about is history: the worker can no longer touch it
create policy run_notifications_worker_update on run_notifications for update to prism_generation_worker
  using (notified_at is null)
  with check (true);

grant select, delete on push_subscriptions to prism_generation_worker;
grant update (welcomed_at) on push_subscriptions to prism_generation_worker;
create policy push_subscriptions_worker_select on push_subscriptions for select to prism_generation_worker
  using (true);
create policy push_subscriptions_worker_update on push_subscriptions for update to prism_generation_worker
  using (welcomed_at is null)
  with check (true);
create policy push_subscriptions_worker_delete on push_subscriptions for delete to prism_generation_worker
  using (true);
